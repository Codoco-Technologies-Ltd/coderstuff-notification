import pg from "pg";
import type { Config } from "./config.ts";

/** In order; each runs once in each company's database. Never change one that has been released. */
const MIGRATIONS = [
  `
  -- What each person was told. In-app ones are read from here; the rest are also handed to the consumer.
  CREATE TABLE notification.notifications (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    event_id uuid NOT NULL,
    type varchar(60) NOT NULL,
    user_id uuid NOT NULL,
    channel varchar(8) NOT NULL CHECK (channel IN ('in_app','email','sms','push')),
    subject text NOT NULL,
    body text NOT NULL,
    link varchar(500),
    locale varchar(16) NOT NULL,
    priority varchar(6) NOT NULL CHECK (priority IN ('normal','urgent')),
    not_before timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    queued_at timestamptz,
    read_at timestamptz,
    UNIQUE (event_id, user_id, channel)
  );
  CREATE INDEX notifications_user ON notification.notifications (user_id, id);

  -- A company's changes to who is told on which channel. No channels: nobody is told.
  CREATE TABLE notification.matrix (
    event_type varchar(60) NOT NULL,
    recipient varchar(10) NOT NULL CHECK (recipient IN ('requester','approver')),
    channels varchar(8)[] NOT NULL CHECK (channels <@ ARRAY['in_app','email','sms','push']::varchar[]),
    priority varchar(6) NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal','urgent')),
    PRIMARY KEY (event_type, recipient)
  );

  -- A person's own switches. '*' is every event; a named event wins over it. In-app is always on.
  CREATE TABLE notification.preferences (
    user_id uuid NOT NULL,
    event_type varchar(60) NOT NULL DEFAULT '*',
    channel varchar(8) NOT NULL CHECK (channel IN ('email','sms','push')),
    enabled boolean NOT NULL,
    PRIMARY KEY (user_id, event_type, channel)
  );

  -- In the person's own timezone; may run past midnight.
  CREATE TABLE notification.quiet_hours (
    user_id uuid PRIMARY KEY,
    starts time NOT NULL,
    ends time NOT NULL CHECK (ends <> starts)
  );

  -- A company's own wording.
  CREATE TABLE notification.templates (
    key varchar(60) NOT NULL,
    locale varchar(16) NOT NULL,
    subject text NOT NULL,
    body text NOT NULL,
    PRIMARY KEY (key, locale)
  );
  `,
];

/** One small pool per company database. The schema is created the first time a company is seen. */
export class TenantDatabases {
  private readonly server: Config["database"];
  private readonly pools = new Map<string, Promise<pg.Pool>>();

  constructor(server: Config["database"]) {
    this.server = server;
  }

  get(database: string): Promise<pg.Pool> {
    // The name comes over the network: only a company database may be opened.
    if (!/^t_[0-9a-f]{32}$/.test(database)) {
      return Promise.reject(new Error("Not a company database name."));
    }

    let pool = this.pools.get(database);
    if (pool === undefined) {
      pool = this.open(database);
      this.pools.set(database, pool);
      // Tried again next time.
      pool.catch(() => this.pools.delete(database));
    }

    return pool;
  }

  async close(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.allSettled(pools.map(async (pool) => (await pool).end()));
  }

  private async open(database: string): Promise<pg.Pool> {
    const pool = new pg.Pool({
      ...this.server,
      database,
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5000,
      query_timeout: 10_000,
    });
    // An idle connection the server drops must not end the process.
    pool.on("error", () => {});

    try {
      await transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('notification.migrate'))");
        await client.query("CREATE SCHEMA IF NOT EXISTS notification");
        await client.query(
          "CREATE TABLE IF NOT EXISTS notification.migrations (id int PRIMARY KEY)",
        );
        const done = await client.query<{ id: number }>("SELECT id FROM notification.migrations");
        for (const [id, sql] of MIGRATIONS.entries()) {
          if (done.rows.some((row) => row.id === id)) continue;
          await client.query(sql);
          await client.query("INSERT INTO notification.migrations (id) VALUES ($1)", [id]);
        }
      });
    } catch (error) {
      await pool.end();
      throw error;
    }

    return pool;
  }
}

export async function transaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken = false;

  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // A connection that cannot roll back is thrown away, not handed to the next caller.
    await client.query("ROLLBACK").catch(() => (broken = true));
    throw error;
  } finally {
    client.release(broken);
  }
}
