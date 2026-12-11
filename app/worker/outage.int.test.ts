// A database outage longer than the old redelivery burst: the batch and receipt consumers back off
// and hold their messages instead of spending the delivery limit, so nothing is dead-lettered and
// every delivery is settled once the database is back. The database sits behind a TCP proxy the
// test closes (connections refused and reset) and reopens.
import { createServer, connect, type Server, type Socket } from "node:net";
import type { Connection } from "rabbitmq-client";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import type { Channel } from "../../contracts/alerts.ts";
import { consumeBatches, consumeReceipts } from "../../adapters/broker/consumer.ts";
import { createBrokerPublisher, type BrokerPublisher } from "../../adapters/broker/publisher.ts";
import { startRabbit, type TestRabbit } from "../../adapters/broker/testing.ts";
import { DELIVERY_QUEUES, declareTopology, dlqOf } from "../../adapters/broker/topology.ts";
import { createDb, type Db } from "../../adapters/db/client.ts";
import { alertWithDeliveries, insertResidentsInSquare } from "../../adapters/db/fixtures.ts";
import { applyReceipt, type ReceiptResult } from "../../adapters/db/repo.ts";
import { startPostgres, type TestDb, type TestPostgres } from "../../adapters/db/testing.ts";
import type { ProviderClient } from "../../adapters/provider/client.ts";
import type { Quota } from "../../adapters/quota/token-bucket.ts";
import { createBatchHandler } from "./batch.ts";

const LIMIT = 3;
const OUTAGE_MS = 5_000;
const POLICY = { baseMs: 50, capMs: 400, maxHoldMs: 1_500 };

/** A TCP proxy that can refuse connections and reset the open ones. */
async function tcpProxy(target: { host: string; port: number }) {
  const sockets = new Set<Socket>();
  let server: Server | undefined;
  let port = 0;
  const listen = () =>
    new Promise<void>((resolve) => {
      server = createServer((client) => {
        const upstream = connect(target.port, target.host);
        for (const s of [client, upstream]) {
          sockets.add(s);
          s.on("close", () => sockets.delete(s));
          s.on("error", () => {});
        }
        // Either side failing closes the other, as a dropped network path would.
        upstream.on("close", () => client.destroy());
        client.on("close", () => upstream.destroy());
        client.pipe(upstream).pipe(client);
      });
      server.listen(port, "127.0.0.1", () => {
        const addr = server!.address();
        if (addr && typeof addr === "object") port = addr.port;
        resolve();
      });
    });
  await listen();
  return {
    port,
    up: listen,
    async down() {
      const closed = new Promise<void>((resolve) => server!.close(() => resolve()));
      for (const s of sockets) s.resetAndDestroy();
      await closed;
    },
    async stop() {
      if (server?.listening) await this.down();
    },
  };
}

let pg: TestPostgres;
let db: TestDb;
let rabbit: TestRabbit;
let conn: Connection;
let publisher: BrokerPublisher;
let proxy: Awaited<ReturnType<typeof tcpProxy>>;
let viaProxy: Db;
const closers: (() => Promise<void>)[] = [];

beforeAll(async () => {
  [pg, rabbit] = await Promise.all([startPostgres(), startRabbit()]);
  db = await pg.freshDb();
  await insertResidentsInSquare(db.owner, 6, ["sms"]);
  conn = await rabbit.connect();
  await declareTopology(conn, { deliveryLimit: LIMIT });
  publisher = createBrokerPublisher(conn, { deliveryLimit: LIMIT });
  const app = new URL(db.appUrl);
  proxy = await tcpProxy({ host: app.hostname, port: Number(app.port) });
  app.hostname = "127.0.0.1";
  app.port = String(proxy.port);
  // A short fixed reconnect backoff: postgres.js otherwise waits up to 20 s between attempts
  // after a run of failures, and the test is about the consumers, not the pool's schedule.
  viaProxy = createDb(app.toString(), {
    max: 4,
    extra: { connect_timeout: 2, backoff: () => 0.1 },
  });
});

afterAll(async () => {
  for (const close of closers) await close().catch(() => {});
  await viaProxy?.end({ timeout: 1 });
  await proxy?.stop();
  await publisher?.close();
  await rabbit?.stop();
  await pg?.stop();
});

async function waitFor(
  check: () => boolean | Promise<boolean>,
  explain: () => Promise<unknown>,
  timeoutMs = 60_000,
) {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) {
      throw new Error(`condition not met in time: ${JSON.stringify(await explain())}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

const depth = async (queue: string) =>
  (await conn.queueDeclare({ queue, passive: true })).messageCount;

async function states(alertId: string) {
  const rows = await db.app<{ attempt_state: string; n: number }[]>`
    select attempt_state::text, count(*)::int as n from deliveries
     where alert_id = ${alertId} group by 1 order by 1`;
  return Object.fromEntries(rows.map((r) => [r.attempt_state, r.n]));
}

test("a database outage longer than the redelivery burst dead-letters nothing and strands no delivery", async () => {
  const { alertId, deliveryIds } = await alertWithDeliveries(db, { mode: "keyed" });
  const batchId = (
    await db.app<{ batch_id: number }[]>`
      select distinct batch_id from deliveries where alert_id = ${alertId}`
  )[0]!.batch_id;
  const key = (
    await db.app<{ delivery_key: string }[]>`
      select delivery_key from deliveries where id = ${deliveryIds[0]!}`
  )[0]!.delivery_key;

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
    sql: viaProxy,
    channel: "sms",
    providerMode: "keyed",
    workerId: "outage-worker",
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

  await proxy.down();
  const verdicts: (string | null)[] = [];
  const errors: string[] = [];
  const onError = (e: unknown, verdict: string | null) => {
    verdicts.push(verdict);
    const { code, name, message } = e as { code?: unknown; name?: unknown; message?: unknown };
    errors.push(`${String(verdict)} ${String(name)} ${String(code)} ${String(message)}`);
  };
  const batches = consumeBatches(conn, "sms", {
    prefetch: 1,
    deliveryLimit: LIMIT,
    transient: POLICY,
    handler: ({ body }) => handle(body),
    onError,
  });
  const results: ReceiptResult[] = [];
  const receipts = consumeReceipts(conn, {
    prefetch: 1,
    deliveryLimit: LIMIT,
    transient: POLICY,
    handler: async ({ body }) => {
      results.push(await applyReceipt(viaProxy, body));
    },
    onError,
  });
  closers.push(
    () => batches.close(),
    () => receipts.close(),
  );

  await publisher.publishBatch({ batchId: Number(batchId), alertId, channel: "sms" });
  await publisher.publishReceipt({
    receiptId: "outage-r1",
    providerMessageId: "pm-early",
    clientReference: key,
    channel: "sms",
    status: "sent",
    sequence: 1,
    occurredAt: new Date().toISOString(),
  });

  await new Promise((r) => setTimeout(r, OUTAGE_MS));
  // Far more failures than the delivery limit, and nothing dead-lettered.
  expect(verdicts.length).toBeGreaterThan(2 * LIMIT);
  expect(verdicts).toContain("retry");
  expect(verdicts).toContain("release");
  expect(verdicts.filter((v) => v === "requeue" || v === "dead_letter")).toEqual([]);
  expect(await depth(dlqOf(DELIVERY_QUEUES.sms))).toBe(0);
  expect(await depth(dlqOf("receipts"))).toBe(0);
  expect(await states(alertId)).toEqual({ queued: 6 });

  await proxy.up();
  const upAt = errors.length;
  const explain = async () => ({
    states: await states(alertId),
    sent: sent.length,
    results,
    depths: {
      sms: await depth(DELIVERY_QUEUES.sms),
      smsDlq: await depth(dlqOf(DELIVERY_QUEUES.sms)),
      receipts: await depth("receipts"),
      receiptsDlq: await depth(dlqOf("receipts")),
    },
    errorsAfterUp: errors.slice(upAt).slice(-10),
  });
  await waitFor(
    async () => (await states(alertId))["accepted"] === 6 && results.length === 1,
    explain,
  );
  await waitFor(
    async () => (await depth(DELIVERY_QUEUES.sms)) === 0 && (await depth("receipts")) === 0,
    explain,
  );
  await Promise.all([batches.close(), receipts.close()]);

  expect(sent).toHaveLength(6);
  expect(new Set(sent).size).toBe(6);
  expect(results).toEqual(["applied"]);
  expect(await depth(dlqOf(DELIVERY_QUEUES.sms))).toBe(0);
  expect(await depth(dlqOf("receipts"))).toBe(0);
  const queued = await db.app<{ n: number }[]>`
    select count(*)::int as n from deliveries where alert_id = ${alertId} and attempt_state = 'queued'`;
  expect(queued[0]!.n).toBe(0);
});
