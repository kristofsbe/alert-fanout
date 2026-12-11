// Redrive: move messages from `<queue>.dlq` back to `<queue>` (docs/design.md, "Dead letters").
//
// Each message is taken from the DLQ un-acked, published again to its work queue (confirmed,
// mandatory) and only then acked on the DLQ. A crash between the two leaves it in both queues,
// which is harmless: every handler is idempotent per delivery (the batch handler claims each
// delivery in the database; apply_receipt deduplicates by receipt id). The republished message
// is new, so its `x-delivery-count` starts at 0.
//
// At most the DLQ depth seen at the start is moved, so messages that fail again and come back to
// the DLQ during the run are not looped. A body that does not parse for the queue is kept in the
// DLQ (held un-acked until the end, then returned): it would only be dead-lettered again.
import type { Connection } from "rabbitmq-client";
import { decode } from "./consumer.ts";
import { BatchMessage, ReceiptMessage } from "./messages.ts";
import { createBrokerPublisher } from "./publisher.ts";
import { dlqOf, ROUTING_KEYS, type TopologyOptions, type WorkQueue } from "./topology.ts";

export type RedriveResult = { queue: WorkQueue; moved: number; kept: number };

export type RedriveOptions = TopologyOptions & {
  /** Move at most this many messages. */
  readonly limit?: number;
};

const schemaOf = (queue: WorkQueue) => (queue === "receipts" ? ReceiptMessage : BatchMessage);

export async function redrive(
  conn: Connection,
  queue: WorkQueue,
  opts: RedriveOptions = {},
): Promise<RedriveResult> {
  const dlq = dlqOf(queue);
  const schema = schemaOf(queue);
  const publisher = createBrokerPublisher(
    conn,
    opts.deliveryLimit === undefined ? {} : { deliveryLimit: opts.deliveryLimit },
  );
  const ch = await conn.acquire();
  const kept: number[] = [];
  let moved = 0;
  try {
    const { messageCount } = await ch.queueDeclare({ queue: dlq, passive: true });
    const max = Math.min(messageCount, opts.limit ?? Number.POSITIVE_INFINITY);
    for (let seen = 0; seen < max; seen++) {
      const msg = await ch.basicGet({ queue: dlq, noAck: false });
      if (msg === undefined) break;
      let body: unknown;
      try {
        body = schema.parse(decode(msg));
      } catch {
        kept.push(msg.deliveryTag);
        continue;
      }
      try {
        await publisher.publishConfirmed({ routingKey: ROUTING_KEYS[queue] }, body);
      } catch (e) {
        await ch.basicNack({ deliveryTag: msg.deliveryTag, requeue: true });
        throw e;
      }
      await ch.basicAck({ deliveryTag: msg.deliveryTag });
      moved += 1;
    }
    for (const deliveryTag of kept) await ch.basicNack({ deliveryTag, requeue: true });
    return { queue, moved, kept: kept.length };
  } finally {
    // Closing the channel also returns anything still un-acked to the DLQ.
    await ch.close().catch(() => {});
    await publisher.close().catch(() => {});
  }
}
