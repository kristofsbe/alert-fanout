// Redrive against a real RabbitMQ and database: a dead-lettered batch (twice, as after a crash
// mid-redrive) and a dead-lettered receipt go back to their queues and are processed once; a body
// that does not parse stays in the DLQ.
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { Connection } from "rabbitmq-client";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import type { Channel } from "../../contracts/alerts.ts";
import { consumeBatches, consumeReceipts } from "../../adapters/broker/consumer.ts";
import { createBrokerPublisher, type BrokerPublisher } from "../../adapters/broker/publisher.ts";
import { redrive } from "../../adapters/broker/redrive.ts";
import { startRabbit, type TestRabbit } from "../../adapters/broker/testing.ts";
import {
  DEAD_LETTER_EXCHANGE,
  DEFAULT_DELIVERY_LIMIT,
  DELIVERY_QUEUES,
  declareTopology,
  dlqOf,
} from "../../adapters/broker/topology.ts";
import { alertWithDeliveries, insertResidentsInSquare } from "../../adapters/db/fixtures.ts";
import { applyReceipt, type ReceiptResult } from "../../adapters/db/repo.ts";
import { startPostgres, type TestDb, type TestPostgres } from "../../adapters/db/testing.ts";
import type { ProviderClient } from "../../adapters/provider/client.ts";
import type { Quota } from "../../adapters/quota/token-bucket.ts";
import { createBatchHandler } from "../worker/batch.ts";

// The entry point declares the default topology, so the test uses the default limit too.
const LIMIT = DEFAULT_DELIVERY_LIMIT;
const SMS = DELIVERY_QUEUES.sms;
let pg: TestPostgres;
let db: TestDb;
let rabbit: TestRabbit;
let conn: Connection;
let publisher: BrokerPublisher;

beforeAll(async () => {
  [pg, rabbit] = await Promise.all([startPostgres(), startRabbit()]);
  db = await pg.freshDb();
  await insertResidentsInSquare(db.owner, 6, ["sms"]);
  conn = await rabbit.connect();
  await declareTopology(conn, { deliveryLimit: LIMIT });
  publisher = createBrokerPublisher(conn, { deliveryLimit: LIMIT });
});

afterAll(async () => {
  await publisher?.close();
  await rabbit?.stop();
  await pg?.stop();
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 100));
  }
}

const depth = async (queue: string) =>
  (await conn.queueDeclare({ queue, passive: true })).messageCount;

test("dead-lettered batches and receipts go back to their queues and are processed once", async () => {
  const { alertId, deliveryIds } = await alertWithDeliveries(db, { mode: "keyed" });
  const batchId = (
    await db.app<{ batch_id: number }[]>`
      select distinct batch_id from deliveries where alert_id = ${alertId}`
  )[0]!.batch_id;
  const key = (
    await db.app<{ delivery_key: string }[]>`
      select delivery_key from deliveries where id = ${deliveryIds[0]!}`
  )[0]!.delivery_key;
  const batch = { batchId: Number(batchId), alertId, channel: "sms" as const };

  // A handler bug dead-letters the batch after LIMIT deliveries.
  const broken = consumeBatches(conn, "sms", {
    prefetch: 1,
    deliveryLimit: LIMIT,
    handler: () => Promise.reject(new Error("handler bug")),
  });
  await publisher.publishBatch(batch);
  await waitFor(async () => (await depth(dlqOf(SMS))) === 1);
  await broken.close();
  // A second copy (a redrive that crashed after its publish) and a body no consumer can parse.
  await publisher.publishConfirmed(
    { exchange: DEAD_LETTER_EXCHANGE, routingKey: dlqOf(SMS) },
    batch,
  );
  await publisher.publishConfirmed(
    { exchange: DEAD_LETTER_EXCHANGE, routingKey: dlqOf(SMS) },
    { not: "a batch" },
  );
  await publisher.publishConfirmed(
    { exchange: DEAD_LETTER_EXCHANGE, routingKey: dlqOf("receipts") },
    {
      receiptId: "redrive-r1",
      providerMessageId: "pm-early",
      clientReference: key,
      channel: "sms",
      status: "sent",
      sequence: 1,
      occurredAt: new Date().toISOString(),
    },
  );
  expect(await depth(dlqOf(SMS))).toBe(3);

  expect(await redrive(conn, SMS, { deliveryLimit: LIMIT })).toEqual({
    queue: SMS,
    moved: 2,
    kept: 1,
  });
  // The entry point, as an operator runs it.
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [resolve(import.meta.dirname, "main.ts"), "receipts"],
    { env: { ...process.env, AMQP_URL: rabbit.url } },
  );
  expect(stdout).toMatch(/"msg":"redriven","queue":"receipts","moved":1,"kept":0/);
  expect(await depth(dlqOf(SMS))).toBe(1);
  expect(await depth(dlqOf("receipts"))).toBe(0);
  expect(await depth(SMS)).toBe(2);
  expect(await depth("receipts")).toBe(1);

  const sent: string[] = [];
  const provider: ProviderClient = {
    send(k) {
      sent.push(k);
      return Promise.resolve({
        result: { kind: "response", status: 202, body: { kind: "accepted", replayed: false } },
        providerMessageId: `pm-${sent.length}`,
        retryAfterSeconds: null,
        providerMode: null,
      });
    },
    info: () => Promise.reject(new Error("not used")),
  };
  const quota: Quota<Channel> = {
    take: () => Promise.resolve({ granted: true, waitMs: 0 }),
    takeAt: () => Promise.reject(new Error("not used")),
  };
  const handle = createBatchHandler({
    sql: db.app,
    channel: "sms",
    providerMode: "keyed",
    workerId: "redrive-worker",
    quota,
    provider,
    leaseMs: 30_000,
    sendTimeoutMs: 1_000,
    leaseMarginMs: 500,
    backoff: { baseMs: 1, capMs: 2 },
    maxRetryAfterMs: 10,
    limit: (task) => task(),
    onFatal: (e) => {
      throw e;
    },
    afterAccept: () => {},
    signal: new AbortController().signal,
    rng: () => 0.5,
    log: () => {},
  });
  let handled = 0;
  const batches = consumeBatches(conn, "sms", {
    prefetch: 1,
    deliveryLimit: LIMIT,
    handler: async ({ body }) => {
      await handle(body);
      handled += 1;
    },
  });
  const results: ReceiptResult[] = [];
  const receipts = consumeReceipts(conn, {
    prefetch: 1,
    deliveryLimit: LIMIT,
    handler: async ({ body }) => {
      results.push(await applyReceipt(db.app, body));
    },
  });
  await waitFor(() => handled === 2 && results.length === 1);
  await waitFor(async () => (await depth(SMS)) === 0 && (await depth("receipts")) === 0);
  await Promise.all([batches.close(), receipts.close()]);

  // Both copies were handled; each delivery was sent once.
  expect(sent).toHaveLength(6);
  expect(new Set(sent).size).toBe(6);
  expect(results).toEqual(["applied"]);
  const states = await db.app<{ attempt_state: string; n: number }[]>`
    select attempt_state::text, count(*)::int as n from deliveries
     where alert_id = ${alertId} group by 1`;
  expect(states).toEqual([{ attempt_state: "accepted", n: 6 }]);
  expect(await depth(dlqOf(SMS))).toBe(1);
  expect(await depth(dlqOf("receipts"))).toBe(0);
});
