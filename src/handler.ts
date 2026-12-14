import type pg from "pg";
import type { CoreClient, Person, Recipients } from "./core.ts";
import { transaction, type TenantDatabases } from "./db.ts";
import {
  language,
  MATRIX,
  quietUntil,
  render,
  TEMPLATES,
  type Channel,
  type Rule,
  type Template,
} from "./rules.ts";

/** An event that will never be readable: it goes straight to the dead letters. */
export class InvalidEvent extends Error {}

export interface Event {
  event_id: string;
  type: string;
  tenant_id: string;
  data: Record<string, unknown>;
}

export interface Delivery {
  notification_id: string;
  tenant_id: string;
  /** The company's database, where the consumer keeps what became of the message. */
  database: string;
  channel: Exclude<Channel, "in_app">;
  priority: string;
  not_before: string | null;
  to: { user_id: string; name: string; email?: string; phone?: string };
  subject: string;
  body: string;
  link: string | null;
  locale: string;
}

export interface Dependencies {
  core: Pick<CoreClient, "recipients">;
  databases: TenantDatabases;
  /** Returns once the broker has the message. */
  deliver: (delivery: Delivery) => Promise<void>;
  now?: () => Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

export function parse(content: Buffer): Event {
  let event: Partial<Event> | null;
  try {
    event = JSON.parse(content.toString("utf8")) as Partial<Event> | null;
  } catch {
    throw new InvalidEvent("Not JSON.");
  }
  if (
    !isId(event?.event_id) ||
    !isId(event.tenant_id) ||
    typeof event.type !== "string" ||
    typeof event.data !== "object" ||
    event.data === null
  ) {
    throw new InvalidEvent("Not an event envelope.");
  }

  return event as Event;
}

/** What an event is about: who to tell and with which words. Null when nobody is to be told. */
interface About {
  rule: keyof typeof MATRIX;
  template: string;
  users: string[];
  request: string;
}

function subject(event: Event): About | null {
  const { data } = event;
  const request = data.request_id;

  if (event.type === "approval.assigned") {
    const users = data.user_ids;
    if (!isId(request) || !Array.isArray(users) || !users.every(isId)) {
      throw new InvalidEvent("Bad approval.assigned data.");
    }
    return { rule: event.type, template: event.type, users, request };
  }

  if (event.type === "approval.decided") {
    if (!isId(request)) throw new InvalidEvent("Bad approval.decided data.");
    // Cancelled by the person who asked; and early events did not say who that was.
    const template = `approval.${String(data.status)}`;
    if (!isId(data.requested_by) || !Object.hasOwn(TEMPLATES, template)) return null;
    return { rule: event.type, template, users: [data.requested_by], request };
  }

  return null;
}

/**
 * Safe to run again for the same event: a person is written to once per channel, and only messages the broker has
 * not yet confirmed are sent.
 */
export async function handle(event: Event, { core, databases, deliver, now }: Dependencies) {
  const about = subject(event);
  if (about === null || about.users.length === 0) return;

  const found = await core.recipients(event.tenant_id, about.users, about.request);
  if (found === null || found.users.length === 0) return;
  // Answered while the event was on its way: nobody is asked to do what is done.
  if (event.type === "approval.assigned" && found.request?.status !== "pending") return;

  const pool = await databases.get(found.database);
  await transaction(pool, (client) => write(client, event, about, found, now?.() ?? new Date()));

  const waiting = await pool.query<{
    id: string;
    user_id: string;
    channel: Delivery["channel"];
    priority: string;
    not_before: Date | null;
    subject: string;
    body: string;
    link: string | null;
    locale: string;
  }>(
    `SELECT id, user_id, channel, priority, not_before, subject, body, link, locale
     FROM notification.notifications
     WHERE event_id = $1 AND channel <> 'in_app' AND queued_at IS NULL ORDER BY id`,
    [event.event_id],
  );

  for (const row of waiting.rows) {
    const person = found.users.find((user) => user.id === row.user_id);
    // No longer a member: not sent.
    if (person === undefined) continue;

    const address = contact(person, row.channel);
    if (address === null) continue;

    await deliver({
      notification_id: row.id,
      tenant_id: event.tenant_id,
      database: found.database,
      channel: row.channel,
      priority: row.priority,
      not_before: row.not_before?.toISOString() ?? null,
      to: { user_id: person.id, name: person.name, ...address },
      subject: row.subject,
      body: row.body,
      link: row.link,
      locale: row.locale,
    });
    await pool.query("UPDATE notification.notifications SET queued_at = now() WHERE id = $1", [
      row.id,
    ]);
  }
}

/** Null when this person cannot be reached that way. Push needs no address: the consumer knows the devices. */
function contact(person: Person, channel: Channel): { email?: string; phone?: string } | null {
  if (channel === "email") return person.email ? { email: person.email } : null;
  if (channel === "sms") return person.phone ? { phone: person.phone } : null;
  return {};
}

async function write(
  client: pg.PoolClient,
  event: Event,
  about: About,
  found: Recipients,
  now: Date,
) {
  const ids = found.users.map((user) => user.id);
  const standard = MATRIX[about.rule];
  const override = await client.query<Pick<Rule, "channels" | "priority">>(
    // Cast: node-postgres does not read an array of a varchar domain back as an array by itself.
    `SELECT channels::text[] AS channels, priority FROM notification.matrix
     WHERE event_type = $1 AND recipient = $2`,
    [about.rule, standard.recipient],
  );
  const rule = override.rows[0] ?? standard;

  const preferences = await client.query<{ user_id: string; channel: Channel; enabled: boolean }>(
    // The named event comes after '*', so it wins below.
    `SELECT user_id, channel, enabled FROM notification.preferences
     WHERE user_id = ANY($1) AND event_type IN ('*', $2) ORDER BY event_type <> '*'`,
    [ids, about.rule],
  );
  const enabled = new Map(
    preferences.rows.map((row) => [`${row.user_id} ${row.channel}`, row.enabled]),
  );

  const quiet = await client.query<{ user_id: string; starts: string; ends: string }>(
    `SELECT user_id, starts::text, ends::text FROM notification.quiet_hours WHERE user_id = ANY($1)`,
    [ids],
  );

  const wording = await client.query<Template & { locale: string }>(
    "SELECT locale, subject, body FROM notification.templates WHERE key = $1",
    [about.template],
  );

  const link = found.company.url ? `${found.company.url}/approvals/${about.request}` : null;

  for (const person of found.users) {
    const locale = person.locale || found.company.locale;
    const template =
      wording.rows.find((row) => row.locale === language(locale)) ??
      TEMPLATES[about.template][language(locale)];
    const values = {
      name: person.name,
      company: found.company.name,
      title: found.request?.title ?? "",
    };
    const hours = quiet.rows.find((row) => row.user_id === person.id);
    const until =
      hours === undefined || rule.priority === "urgent"
        ? null
        : quietUntil(now, person.timezone || found.company.timezone, hours);

    for (const channel of rule.channels) {
      if (channel !== "in_app" && enabled.get(`${person.id} ${channel}`) === false) continue;
      if (contact(person, channel) === null) continue;

      await client.query(
        `INSERT INTO notification.notifications
           (event_id, type, user_id, channel, subject, body, link, locale, priority, not_before)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (event_id, user_id, channel) DO NOTHING`,
        [
          event.event_id,
          about.template,
          person.id,
          channel,
          // A line break in a title must not reach a mail header.
          render(template.subject, values).replace(/[\r\n]+/g, " "),
          render(template.body, values),
          link,
          locale,
          rule.priority,
          channel === "in_app" ? null : until,
        ],
      );
    }
  }
}
