// Against a real PostgreSQL and RabbitMQ (tests/services.sh) and a stand-in for core-api.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import pg from "pg";
import { Broker, DEAD, DELIVERY_CHANNELS, QUEUE, RETRY } from "./broker.ts";
import { CoreClient, type Recipients } from "./core.ts";
import { TenantDatabases } from "./db.ts";
import { handle, type Delivery } from "./handler.ts";

const url = process.env.TEST_RABBITMQ_URL ?? "amqp://coderstuff:localdev@127.0.0.1:5674";
const server = {
  host: process.env.TEST_DB_HOST ?? "127.0.0.1",
  port: Number(process.env.TEST_DB_PORT ?? 5433),
  user: "coderstuff",
  password: "localdev",
};

const keys = generateKeyPairSync("ed25519");
const tenant = randomUUID();
const database = `t_${tenant.replaceAll("-", "")}`;
const rina = randomUUID();
const karim = randomUUID();

const person = (id: string, name: string, locale: string | null, email: string | null) => ({
  id,
  name,
  locale,
  timezone: null,
  email,
  phone: null,
});

let down = false;
let status = "pending";
let missing = false;
const tokens: Record<string, unknown>[] = [];
const core = createServer((request, response) => {
  const [head, claims, signature] = request.headers
    .authorization!.slice("Bearer ".length)
    .split(".");
  const signed = verify(
    null,
    Buffer.from(`${head}.${claims}`),
    keys.publicKey,
    Buffer.from(signature, "base64url"),
  );
  tokens.push(JSON.parse(Buffer.from(claims, "base64url").toString()) as Record<string, unknown>);
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const asked = (JSON.parse(body) as { user_ids: string[] }).user_ids;
    const answer: Recipients = {
      database,
      company: {
        name: "Acme",
        locale: "en",
        timezone: "Asia/Dhaka",
        url: "https://acme.example.test",
      },
      users: [
        person(rina, "Rina", null, "rina@acme.test"),
        person(karim, "Karim", "bn-BD", null),
      ].filter((user) => asked.includes(user.id)),
      request: { title: "Two\ndays", status },
    };
    response.writeHead(!signed ? 401 : down ? 503 : missing ? 404 : 200, {
      "Content-Type": "application/json",
    });
    response.end(JSON.stringify(answer));
  });
});

const databases = new TenantDatabases(server);
let admin: pg.Client;
let connection: ChannelModel;
let channel: ConfirmChannel;
let broker: Broker;
let client: CoreClient;

before(async () => {
  admin = new pg.Client({ ...server, database: "postgres" });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database}`);
  await new Promise<void>((done) => core.listen(0, "127.0.0.1", done));
  client = new CoreClient(
    `http://127.0.0.1:${(core.address() as { port: number }).port}`,
    keys.privateKey,
  );

  connection = await amqp.connect(url);
  channel = await connection.createConfirmChannel();
  broker = new Broker({
    url,
    retryMs: 200,
    handle: (event, deliver) => handle(event, { core: client, databases, deliver }),
  });
  await broker.start();
});

beforeEach(async () => {
  down = false;
  missing = false;
  status = "pending";
  for (const queue of [
    QUEUE,
    RETRY,
    DEAD,
    ...DELIVERY_CHANNELS.map((name) => `deliveries.${name}`),
  ]) {
    await channel.purgeQueue(queue);
  }
});

after(async () => {
  await broker.stop();
  await connection.close();
  await databases.close();
  core.close();
  await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
  await admin.end();
});

const event = (type: string, data: Record<string, unknown>) => ({
  event_id: randomUUID(),
  type,
  version: 1,
  tenant_id: tenant,
  occurred_at: new Date().toISOString(),
  data,
});

const assigned = () =>
  event("approval.assigned", {
    request_id: randomUUID(),
    user_ids: [rina, karim],
    requested_by: randomUUID(),
  });

async function send(value: object, key = "approval.assigned") {
  channel.publish("events", key, Buffer.from(JSON.stringify(value)), { messageId: randomUUID() });
  await channel.waitForConfirms();
}

/** Waits for the queue to hold what is expected, then takes it. */
async function take<T>(queue: string, count: number): Promise<T[]> {
  const taken: T[] = [];
  for (let tries = 0; taken.length < count; tries++) {
    const message = await channel.get(queue, { noAck: true });
    if (message) taken.push(JSON.parse(message.content.toString()) as T);
    else if (tries > 100) assert.fail(`Only ${taken.length} of ${count} on ${queue}.`);
    else await sleep(100);
  }
  return taken;
}

async function rows(eventId: string) {
  const pool = await databases.get(database);
  const found = await pool.query(
    "SELECT user_id, channel, subject, body, queued_at, not_before FROM notification.notifications WHERE event_id = $1",
    [eventId],
  );
  return found.rows as {
    user_id: string;
    channel: string;
    subject: string;
    body: string;
    queued_at: Date | null;
  }[];
}

test("tells each person once, on the channels that reach them, in their language", async () => {
  const sent = assigned();
  await send(sent);
  const [email] = await take<Delivery>("deliveries.email", 1);
  await take("deliveries.push", 2);

  assert.equal(email.to.email, "rina@acme.test");
  assert.equal(email.database, database);
  assert.equal(email.subject, "Waiting for your approval: Two days");
  assert.equal(email.link, `https://acme.example.test/approvals/${String(sent.data.request_id)}`);
  assert.equal(tokens.at(-1)!.tid, tenant);

  // Karim has no email address: in-app and push only, in Bangla.
  const written = await rows(sent.event_id);
  assert.deepEqual(
    written.map((row) => `${row.user_id === rina ? "rina" : "karim"} ${row.channel}`).sort(),
    ["karim in_app", "karim push", "rina email", "rina in_app", "rina push"],
  );
  assert.ok(written.find((row) => row.user_id === karim)!.subject.startsWith("আপনার"));

  // The same event again writes and sends nothing.
  await send(sent);
  await sleep(1000);
  assert.equal((await rows(sent.event_id)).length, 5);
  assert.equal(await channel.get("deliveries.email", { noAck: true }), false);
});

test("a person's switches and quiet hours, and a company's wording, are followed", async () => {
  const pool = await databases.get(database);
  await pool.query("INSERT INTO notification.preferences VALUES ($1, '*', 'push', false)", [rina]);
  await pool.query("INSERT INTO notification.quiet_hours VALUES ($1, '00:00', '23:59')", [rina]);
  await pool.query(
    "INSERT INTO notification.templates VALUES ('approval.approved', 'en', 'Yes: {title}', 'Ok {name}')",
  );

  const sent = event("approval.decided", {
    request_id: randomUUID(),
    status: "approved",
    requested_by: rina,
  });
  await send(sent, "approval.decided");
  const [email] = await take<Delivery>("deliveries.email", 1);

  assert.equal(email.subject, "Yes: Two days");
  assert.ok(new Date(email.not_before!) > new Date());
  assert.deepEqual((await rows(sent.event_id)).map((row) => row.channel).sort(), [
    "email",
    "in_app",
  ]);

  await pool.query("DELETE FROM notification.preferences; DELETE FROM notification.quiet_hours");

  // The company turns this one off altogether.
  await pool.query(
    "INSERT INTO notification.matrix VALUES ('approval.decided', 'requester', '{}', 'normal')",
  );
  const silenced = event("approval.decided", {
    request_id: randomUUID(),
    status: "rejected",
    requested_by: rina,
  });
  await send(silenced, "approval.decided");
  await sleep(1000);
  assert.equal((await rows(silenced.event_id)).length, 0);
});

test("an event waits out core-api being down, and nobody is told of a cancellation", async () => {
  down = true;
  const sent = assigned();
  await send(sent);
  await sleep(500);
  assert.equal(await channel.get("deliveries.email", { noAck: true }), false);
  down = false;
  await take("deliveries.email", 1);

  const asked = tokens.length;
  await send(
    event("approval.decided", {
      request_id: randomUUID(),
      status: "cancelled",
      requested_by: rina,
    }),
    "approval.decided",
  );
  await sleep(500);
  assert.equal(tokens.length, asked);
});

test("what cannot be handled ends in the dead letters", async () => {
  await send({ nonsense: true });
  await take(DEAD, 1);

  down = true;
  const sent = assigned();
  await send(sent);
  const [dead] = await take<{ event_id: string }>(DEAD, 1);
  assert.equal(dead.event_id, sent.event_id);
});

test("a decided request asks nobody, and a missing endpoint drops nothing", async () => {
  status = "approved";
  const late = assigned();
  await send(late);
  await sleep(700);
  assert.equal((await rows(late.event_id)).length, 0);

  status = "pending";
  missing = true;
  const sent = assigned();
  await send(sent);
  const [dead] = await take<{ event_id: string }>(DEAD, 1);
  assert.equal(dead.event_id, sent.event_id);
});
