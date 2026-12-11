// RabbitMQ topology. Declaring it is idempotent: every declare carries the same arguments, so a
// second declare (another process, a reconnect) is a no-op. Changing an argument of an existing
// queue makes the broker refuse the declare (PRECONDITION_FAILED): that needs a new queue name.
//
//   exchange alert-fanout (direct, durable)
//     "sms" | "email" | "push" -> deliveries.<channel>   (quorum)
//     "receipt"                -> receipts               (quorum)
//   exchange alert-fanout.dlx (direct, durable)
//     "<queue>.dlq"            -> <queue>.dlq            (quorum)
//
// Every work queue has `x-delivery-limit` (the broker dead-letters a message once it has been
// returned more than that many times) and dead-letters to its own `.dlq` queue. Quorum queues
// support only per-consumer prefetch (no global QoS), set by the consumer helper.
import type { Connection } from "rabbitmq-client";

export const EXCHANGE = "alert-fanout";
export const DEAD_LETTER_EXCHANGE = "alert-fanout.dlx";

export type DeliveryChannel = "sms" | "email" | "push";
export type WorkQueue = "deliveries.sms" | "deliveries.email" | "deliveries.push" | "receipts";

export const DELIVERY_QUEUES = {
  sms: "deliveries.sms",
  email: "deliveries.email",
  push: "deliveries.push",
} as const satisfies Record<DeliveryChannel, WorkQueue>;
export const RECEIPTS_QUEUE = "receipts" satisfies WorkQueue;
export const RECEIPT_ROUTING_KEY = "receipt";

/** Routing key on EXCHANGE for each work queue. */
export const ROUTING_KEYS = {
  "deliveries.sms": "sms",
  "deliveries.email": "email",
  "deliveries.push": "push",
  receipts: RECEIPT_ROUTING_KEY,
} as const satisfies Record<WorkQueue, string>;

export const WORK_QUEUES = Object.keys(ROUTING_KEYS) as WorkQueue[];
export const dlqOf = (queue: WorkQueue) => `${queue}.dlq` as const;

/** Redeliveries before the broker dead-letters a message (RabbitMQ 4 default is 20). */
export const DEFAULT_DELIVERY_LIMIT = 10;

export type TopologyOptions = { readonly deliveryLimit?: number };

type QueueDeclare = {
  queue: string;
  durable: true;
  arguments: { "x-queue-type": "quorum" } & Record<string, string | number>;
};

/** Work queue arguments. */
export function queueDeclaration(queue: WorkQueue, opts: TopologyOptions = {}): QueueDeclare {
  return {
    queue,
    durable: true,
    arguments: {
      "x-queue-type": "quorum",
      "x-delivery-limit": opts.deliveryLimit ?? DEFAULT_DELIVERY_LIMIT,
      "x-dead-letter-exchange": DEAD_LETTER_EXCHANGE,
      "x-dead-letter-routing-key": dlqOf(queue),
      // Dead-letter with publisher confirms inside the broker, so a dead-lettered message is not
      // dropped if the DLQ is briefly unavailable. Requires overflow reject-publish.
      "x-dead-letter-strategy": "at-least-once",
      "x-overflow": "reject-publish",
    },
  };
}

export function topology(opts: TopologyOptions = {}) {
  return {
    exchanges: [
      { exchange: EXCHANGE, type: "direct", durable: true },
      { exchange: DEAD_LETTER_EXCHANGE, type: "direct", durable: true },
    ],
    queues: [
      ...WORK_QUEUES.map((q) => queueDeclaration(q, opts)),
      ...WORK_QUEUES.map((q) => ({
        queue: dlqOf(q),
        durable: true as const,
        arguments: { "x-queue-type": "quorum" as const },
      })),
    ],
    queueBindings: [
      ...WORK_QUEUES.map((q) => ({ exchange: EXCHANGE, queue: q, routingKey: ROUTING_KEYS[q] })),
      ...WORK_QUEUES.map((q) => ({
        exchange: DEAD_LETTER_EXCHANGE,
        queue: dlqOf(q),
        routingKey: dlqOf(q),
      })),
    ],
  };
}

export async function declareTopology(conn: Connection, opts: TopologyOptions = {}): Promise<void> {
  const t = topology(opts);
  for (const e of t.exchanges) await conn.exchangeDeclare(e);
  for (const q of t.queues) await conn.queueDeclare(q);
  for (const b of t.queueBindings) await conn.queueBind(b);
}
