// Publisher confirms, mandatory returns, redelivery up to the delivery limit, transient failures
// held and released without spending deliveries, and ack only after the handler, against a real
// RabbitMQ 4.3 (the image compose.yaml pins).
import type { Connection } from "rabbitmq-client";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { consumeBatches, consumeReceipts } from "./consumer.ts";
import type { BatchMessage, ReceiptMessage } from "./messages.ts";
import { PublishRejected, createBrokerPublisher, type BrokerPublisher } from "./publisher.ts";
import { startRabbit, type TestRabbit } from "./testing.ts";
import { DELIVERY_QUEUES, declareTopology, dlqOf } from "./topology.ts";

const LIMIT = 3;
let rabbit: TestRabbit;
let conn: Connection;
let publisher: BrokerPublisher;

const batch = (batchId: number, channel: BatchMessage["channel"]): BatchMessage => ({
  batchId,
  alertId: "00000000-0000-4000-8000-000000000001",
  channel,
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}

const depth = async (queue: string) =>
  (await conn.queueDeclare({ queue, passive: true })).messageCount;

beforeAll(async () => {
  rabbit = await startRabbit();
  conn = await rabbit.connect();
  await declareTopology(conn, { deliveryLimit: LIMIT });
  await declareTopology(conn, { deliveryLimit: LIMIT }); // idempotent
  publisher = createBrokerPublisher(conn, { deliveryLimit: LIMIT });
});

afterAll(async () => {
  await publisher?.close();
  await rabbit?.stop();
});

describe("publishConfirmed", () => {
  test("resolves after the confirm; afterConfirm runs before it resolves", async () => {
    const order: string[] = [];
    await publisher.publishBatch(batch(1, "sms"), {
      afterConfirm: async () => {
        order.push("afterConfirm");
        // The confirm came first: the message is already in its queue.
        expect(await depth(DELIVERY_QUEUES.sms)).toBe(1);
      },
    });
    order.push("resolved");
    expect(order).toEqual(["afterConfirm", "resolved"]);
    const got = await conn.basicGet({ queue: DELIVERY_QUEUES.sms, noAck: true });
    expect(got?.body).toEqual(batch(1, "sms"));
    expect(got?.durable).toBe(true);
  });

  test("rejects when the broker returns the message as unroutable (mandatory)", async () => {
    let hookRan = false;
    const p = publisher.publishConfirmed({ routingKey: "no-such-route" }, batch(2, "sms"), {
      afterConfirm: () => {
        hookRan = true;
      },
    });
    await expect(p).rejects.toBeInstanceOf(PublishRejected);
    await expect(p).rejects.toMatchObject({ reason: "returned" });
    expect(hookRan).toBe(false);
    // A routable publish right after still resolves (the return was matched to its message).
    await publisher.publishBatch(batch(3, "sms"));
    await conn.queuePurge({ queue: DELIVERY_QUEUES.sms });
  });

  test("refuses a body that does not match the schema before publishing", async () => {
    await expect(publisher.publishBatch({ ...batch(4, "sms"), batchId: -1 })).rejects.toThrow();
  });
});

describe("consumer", () => {
  test("a handler that throws is redelivered, then dead-lettered at the delivery limit", async () => {
    const counts: number[] = [];
    const verdicts: (string | null)[] = [];
    const consumer = consumeBatches(conn, "email", {
      prefetch: 1,
      deliveryLimit: LIMIT,
      handler: async ({ deliveryCount }) => {
        counts.push(deliveryCount);
        throw new Error("handler failed");
      },
      onError: (_e, verdict) => verdicts.push(verdict),
    });
    await publisher.publishBatch(batch(10, "email"));
    await waitFor(async () => (await depth(dlqOf(DELIVERY_QUEUES.email))) === 1);
    await consumer.close();
    expect(counts).toEqual([0, 1, 2]);
    expect(verdicts).toEqual(["requeue", "requeue", "dead_letter"]);
    expect(await depth(DELIVERY_QUEUES.email)).toBe(0);
    const dead = await conn.basicGet({ queue: dlqOf(DELIVERY_QUEUES.email), noAck: true });
    expect(dead?.body).toEqual(batch(10, "email"));
  });

  test("acks only after the handler: a consumer killed mid-handler gets it redelivered", async () => {
    const victim = await rabbit.connect();
    let started!: () => void;
    const inHandler = new Promise<void>((r) => (started = r));
    consumeBatches(victim, "push", {
      prefetch: 1,
      deliveryLimit: LIMIT,
      handler: () => {
        started();
        return new Promise<void>(() => {}); // never finishes: the worker dies first
      },
    });
    await publisher.publishBatch(batch(20, "push"));
    await inHandler;
    victim.unsafeDestroy();

    const seen: { body: BatchMessage; redelivered: boolean; deliveryCount: number }[] = [];
    const survivor = consumeBatches(conn, "push", {
      prefetch: 1,
      deliveryLimit: LIMIT,
      handler: async ({ body, redelivered, deliveryCount }) => {
        seen.push({ body, redelivered, deliveryCount });
      },
    });
    await waitFor(() => seen.length === 1);
    await waitFor(async () => (await depth(DELIVERY_QUEUES.push)) === 0);
    await survivor.close();
    // RabbitMQ 4.3 counts the return caused by the dead connection.
    expect(seen).toEqual([{ body: batch(20, "push"), redelivered: true, deliveryCount: 1 }]);
    expect(await depth(dlqOf(DELIVERY_QUEUES.push))).toBe(0);
  });

  test("a transient failure is retried and released without spending a delivery", async () => {
    const refused = () =>
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const counts: number[] = [];
    const verdicts: (string | null)[] = [];
    const consumer = consumeBatches(conn, "sms", {
      prefetch: 1,
      deliveryLimit: LIMIT,
      // Short hold budget: several releases (basic.nack) before the handler succeeds.
      transient: { baseMs: 1, capMs: 10, maxHoldMs: 30 },
      handler: async ({ deliveryCount }) => {
        counts.push(deliveryCount);
        if (counts.length < 6 * LIMIT) throw refused();
      },
      onError: (_e, verdict) => verdicts.push(verdict),
    });
    await publisher.publishBatch(batch(40, "sms"));
    await waitFor(() => counts.length === 6 * LIMIT);
    await waitFor(async () => (await depth(DELIVERY_QUEUES.sms)) === 0);
    await consumer.close();
    // RabbitMQ 4.3 does not count a basic.nack(requeue=true) in x-delivery-count.
    expect(new Set(counts)).toEqual(new Set([0]));
    expect(verdicts).toContain("retry");
    expect(verdicts).toContain("release");
    expect(verdicts.filter((v) => v !== "retry" && v !== "release")).toEqual([]);
    expect(await depth(dlqOf(DELIVERY_QUEUES.sms))).toBe(0);
  });

  test("close() releases a held message at once, uncounted", async () => {
    let calls = 0;
    const consumer = consumeBatches(conn, "sms", {
      prefetch: 1,
      deliveryLimit: LIMIT,
      transient: { baseMs: 60_000, capMs: 60_000, maxHoldMs: 600_000 },
      rng: () => 0.99,
      handler: async () => {
        calls += 1;
        throw Object.assign(new Error("socket closed"), { name: "SocketClosedUnexpectedlyError" });
      },
    });
    await publisher.publishBatch(batch(41, "sms"));
    await waitFor(() => calls === 1);
    const started = Date.now();
    await consumer.close();
    expect(Date.now() - started).toBeLessThan(5_000);
    const back = await conn.basicGet({ queue: DELIVERY_QUEUES.sms, noAck: true });
    expect(back?.body).toEqual(batch(41, "sms"));
    expect(back?.headers?.["x-delivery-count"] ?? 0).toBe(0);
    expect(calls).toBe(1);
  });

  test("headers given to the publisher reach the handler (trace context)", async () => {
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const seen: Readonly<Record<string, unknown>>[] = [];
    const consumer = consumeBatches(conn, "push", {
      prefetch: 1,
      deliveryLimit: LIMIT,
      handler: async ({ headers }) => {
        seen.push(headers);
      },
    });
    await publisher.publishBatch(batch(50, "push"), { headers: { traceparent } });
    await waitFor(() => seen.length === 1);
    await consumer.close();
    expect(seen[0]?.["traceparent"]).toBe(traceparent);
  });

  test("an unparseable body goes to the DLQ without reaching the handler", async () => {
    let calls = 0;
    const consumer = consumeReceipts(conn, {
      prefetch: 1,
      deliveryLimit: LIMIT,
      handler: async (_d: { body: ReceiptMessage }) => {
        calls++;
      },
    });
    await publisher.publishConfirmed({ routingKey: "receipt" }, { not: "a receipt" });
    await waitFor(async () => (await depth(dlqOf("receipts"))) === 1);
    await consumer.close();
    expect(calls).toBe(0);
  });
});
