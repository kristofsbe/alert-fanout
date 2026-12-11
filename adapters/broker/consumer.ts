// Consumer helper: manual ack, only after the handler resolved.
//
// - Handler resolves: basic.ack.
// - Handler throws a transient error (core/failure.ts: a dependency is unreachable or restarting):
//   the message is held un-acked and the handler runs again after a capped exponential backoff.
//   If the hold budget runs out (or the consumer is closing) first, the message is returned with
//   basic.nack(requeue=true). RabbitMQ 4.3 does not count that return in `x-delivery-count`
//   (checked in broker.int.test.ts), so an outage of any length spends no deliveries; while
//   messages are held they also fill the prefetch, so the rest of the queue waits untouched.
// - Handler throws any other error: basic.reject. With requeue=true while the message has
//   deliveries left, so it comes back (RabbitMQ counts these returns for quorum queues in
//   `x-delivery-count`); with requeue=false on the last allowed delivery, so it goes to the
//   queue's `.dlq` now instead of relying on the broker's own `x-delivery-limit` check (which
//   stays as the backstop). An always-failing message therefore reaches the handler exactly
//   `deliveryLimit` times.
// - Body does not parse: basic.reject requeue=false at once (it never will).
// - The process or connection dies mid-handler: nothing was acked, the broker requeues the
//   message for another consumer. RabbitMQ 4.3 counts this return too (the next delivery has
//   x-delivery-count + 1, checked in broker.int.test.ts), so a message that keeps crashing its
//   worker is also dead-lettered by the broker after the limit.
//
// Every handler must be safe to run again for the same message: a held message can also be
// redelivered elsewhere if the channel drops, and a redrive (app/redrive) repeats it on purpose.
//
// Prefetch is per consumer (basic.qos global=false; quorum queues have no global QoS) and equals
// the handler concurrency.
import { setTimeout as delay } from "node:timers/promises";
import { ConsumerStatus, type AsyncMessage, type Connection, type Consumer } from "rabbitmq-client";
import type { z } from "zod";
import {
  classifyFailure,
  DEFAULT_TRANSIENT_POLICY,
  transientStep,
  type TransientPolicy,
} from "../../core/failure.ts";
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
  /** The message headers (the publisher's, e.g. trace context, plus the broker's). */
  readonly headers: Readonly<Record<string, unknown>>;
};

/**
 * What was done after a handler failure. `retry`: transient, held and run again after a backoff;
 * `release`: transient, returned without spending a delivery; `requeue` and `dead_letter`: not
 * transient, as the delivery limit says.
 */
export type DeliveryVerdict = "ack" | "retry" | "release" | "requeue" | "dead_letter";

export type ConsumerOptions<T> = {
  queue: WorkQueue;
  schema: z.ZodType<T>;
  handler: (delivery: Delivery<T>) => Promise<void>;
  /** Messages in flight for this consumer (prefetch and concurrency). */
  prefetch: number;
  /** The `x-delivery-limit` the topology was declared with (DEFAULT_DELIVERY_LIMIT unless set). */
  deliveryLimit: number;
  /** Backoff and hold budget for transient failures (DEFAULT_TRANSIENT_POLICY unless set). */
  transient?: TransientPolicy;
  /** Jitter source for the backoff (Math.random unless set). */
  rng?: () => number;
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

/** The message body as JSON (rabbitmq-client parses application/json bodies itself). */
export function decode(msg: { readonly body: unknown }): unknown {
  const b: unknown = msg.body;
  if (Buffer.isBuffer(b)) return JSON.parse(b.toString("utf8"));
  if (typeof b === "string") return JSON.parse(b);
  return b; // rabbitmq-client already parsed application/json
}

export function startConsumer<T>(conn: Connection, opts: ConsumerOptions<T>): Consumer {
  const { deliveryLimit } = opts;
  const policy = opts.transient ?? DEFAULT_TRANSIENT_POLICY;
  const rng = opts.rng ?? Math.random;
  // Aborted by close(): held messages are released at once instead of waiting out the backoff.
  const closing = new AbortController();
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
      const heldSince = Date.now();
      for (let failures = 1; ; failures++) {
        try {
          await opts.handler({
            body,
            deliveryCount,
            redelivered: msg.redelivered,
            headers: msg.headers ?? {},
          });
          return ConsumerStatus.ACK;
        } catch (e) {
          if (classifyFailure(e) === "permanent") {
            const verdict = failureVerdict(deliveryCount, deliveryLimit);
            opts.onError?.(e, verdict);
            // REQUEUE is basic.reject(requeue=true), which increments x-delivery-count.
            return verdict === "dead_letter" ? ConsumerStatus.DROP : ConsumerStatus.REQUEUE;
          }
          const step = closing.signal.aborted
            ? ({ kind: "release" } as const)
            : transientStep(failures, Date.now() - heldSince, policy, rng);
          opts.onError?.(e, step.kind);
          // NACK is basic.nack(requeue=true), which RabbitMQ 4.3 does not count as a delivery.
          if (step.kind === "release") return ConsumerStatus.NACK;
          await delay(step.ms, undefined, { signal: closing.signal }).catch(() => {});
          if (closing.signal.aborted) return ConsumerStatus.NACK;
        }
      }
    },
  );
  // Setup and connection errors are retried by rabbitmq-client; keep them from crashing.
  consumer.on("error", (e) => opts.onError?.(e, null));
  const close = consumer.close.bind(consumer);
  consumer.close = () => {
    closing.abort();
    return close();
  };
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
