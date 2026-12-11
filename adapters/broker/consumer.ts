// Consumer helper: manual ack, only after the handler resolved.
//
// - Handler resolves: basic.ack.
// - Handler throws: basic.reject. With requeue=true while the message has deliveries left, so it
//   comes back (RabbitMQ counts these returns for quorum queues in `x-delivery-count`); with
//   requeue=false on the last allowed delivery, so it goes to the queue's `.dlq` now instead of
//   relying on the broker's own `x-delivery-limit` check (which stays as the backstop). An
//   always-failing message therefore reaches the handler exactly `deliveryLimit` times.
// - Body does not parse: basic.reject requeue=false at once (it never will).
// - The process or connection dies mid-handler: nothing was acked, the broker requeues the
//   message for another consumer. RabbitMQ 4.3 counts this return too (the next delivery has
//   x-delivery-count + 1, checked in broker.int.test.ts), so a message that keeps crashing its
//   worker is also dead-lettered by the broker after the limit.
//
// Prefetch is per consumer (basic.qos global=false; quorum queues have no global QoS) and equals
// the handler concurrency.
import { ConsumerStatus, type AsyncMessage, type Connection, type Consumer } from "rabbitmq-client";
import type { z } from "zod";
import { BatchMessage, ReceiptMessage } from "./messages.ts";
import {
  DELIVERY_QUEUES,
  RECEIPTS_QUEUE,
  type DeliveryChannel,
  type WorkQueue,
} from "./topology.ts";

export type Delivery<T> = {
  readonly body: T;
  /** Earlier unsuccessful deliveries of this message (`x-delivery-count`, 0 on the first). */
  readonly deliveryCount: number;
  readonly redelivered: boolean;
};

export type DeliveryVerdict = "ack" | "requeue" | "dead_letter";

export type ConsumerOptions<T> = {
  queue: WorkQueue;
  schema: z.ZodType<T>;
  handler: (delivery: Delivery<T>) => Promise<void>;
  /** Messages in flight for this consumer (prefetch and concurrency). */
  prefetch: number;
  /** The `x-delivery-limit` the topology was declared with (DEFAULT_DELIVERY_LIMIT unless set). */
  deliveryLimit: number;
  /**
   * Handler failure or unparseable body, with what was done to the message; or a channel or
   * setup error (verdict null) that rabbitmq-client retries on its own.
   */
  onError?: (error: unknown, verdict: DeliveryVerdict | null) => void;
};

/** What to do with a message whose handler threw, given its earlier deliveries. */
export function failureVerdict(deliveryCount: number, deliveryLimit: number): DeliveryVerdict {
  return deliveryCount + 1 >= deliveryLimit ? "dead_letter" : "requeue";
}

function deliveryCountOf(msg: AsyncMessage): number {
  const raw: unknown = msg.headers?.["x-delivery-count"];
  const n = typeof raw === "number" ? raw : Number(raw ?? 0);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function decode(msg: AsyncMessage): unknown {
  const b: unknown = msg.body;
  if (Buffer.isBuffer(b)) return JSON.parse(b.toString("utf8"));
  if (typeof b === "string") return JSON.parse(b);
  return b; // rabbitmq-client already parsed application/json
}

export function startConsumer<T>(conn: Connection, opts: ConsumerOptions<T>): Consumer {
  const { deliveryLimit } = opts;
  const consumer = conn.createConsumer(
    {
      queue: opts.queue,
      // Passive: the topology is declared by declareTopology and the publisher. A full redeclare
      // here with other arguments would fail (PRECONDITION_FAILED) and retry forever.
      queueOptions: { passive: true },
      qos: { prefetchCount: opts.prefetch },
      concurrency: opts.prefetch,
      noAck: false,
      requeue: false,
    },
    async (msg) => {
      let body: T;
      try {
        body = opts.schema.parse(decode(msg));
      } catch (e) {
        opts.onError?.(e, "dead_letter");
        return ConsumerStatus.DROP;
      }
      const deliveryCount = deliveryCountOf(msg);
      try {
        await opts.handler({ body, deliveryCount, redelivered: msg.redelivered });
        return ConsumerStatus.ACK;
      } catch (e) {
        const verdict = failureVerdict(deliveryCount, deliveryLimit);
        opts.onError?.(e, verdict);
        // REQUEUE is basic.reject(requeue=true), which increments x-delivery-count.
        return verdict === "dead_letter" ? ConsumerStatus.DROP : ConsumerStatus.REQUEUE;
      }
    },
  );
  // Setup and connection errors are retried by rabbitmq-client; keep them from crashing.
  consumer.on("error", (e) => opts.onError?.(e, null));
  return consumer;
}

export function consumeBatches(
  conn: Connection,
  channel: DeliveryChannel,
  opts: Omit<ConsumerOptions<BatchMessage>, "queue" | "schema">,
): Consumer {
  return startConsumer(conn, { ...opts, queue: DELIVERY_QUEUES[channel], schema: BatchMessage });
}

export function consumeReceipts(
  conn: Connection,
  opts: Omit<ConsumerOptions<ReceiptMessage>, "queue" | "schema">,
): Consumer {
  return startConsumer(conn, { ...opts, queue: RECEIPTS_QUEUE, schema: ReceiptMessage });
}
