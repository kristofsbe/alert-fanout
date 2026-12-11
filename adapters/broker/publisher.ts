// Confirmed, mandatory publishing (design.md flow step 3 and 5). `publishConfirmed` resolves only
// when the broker confirmed the message and did not return it as unroutable; it rejects on a
// return, a nack, a closed channel or the timeout. A rejected publish may still have reached a
// queue (e.g. the confirm was lost with the connection); callers republish, which the design
// makes harmless (the batch and the receipt are idempotent downstream).
import { randomUUID } from "node:crypto";
import { AMQPError, type Connection, type Publisher, type ReturnedMessage } from "rabbitmq-client";
import { BatchMessage, ReceiptMessage } from "./messages.ts";
import {
  DELIVERY_QUEUES,
  EXCHANGE,
  RECEIPT_ROUTING_KEY,
  ROUTING_KEYS,
  topology,
  type TopologyOptions,
} from "./topology.ts";

export type PublishOptions = {
  /** Default 10 s. Covers waiting for a channel, the confirm and the return check. */
  readonly timeoutMs?: number;
  /** Failpoint hook: runs after the confirm and before the promise resolves. */
  readonly afterConfirm?: () => void | Promise<void>;
  /** Message headers (trace context), passed to the consumer's handler. */
  readonly headers?: Readonly<Record<string, string>>;
};

export type PublishTarget = { readonly exchange?: string; readonly routingKey: string };

export type BrokerPublisher = {
  /** A batch to `deliveries.<channel>`. */
  publishBatch(msg: BatchMessage, opts?: PublishOptions): Promise<void>;
  /** A receipt to `receipts`. */
  publishReceipt(receipt: ReceiptMessage, opts?: PublishOptions): Promise<void>;
  /** Any JSON body to any target (default exchange: EXCHANGE), confirmed and mandatory. */
  publishConfirmed(target: PublishTarget, body: unknown, opts?: PublishOptions): Promise<void>;
  close(): Promise<void>;
};

export class PublishRejected extends Error {
  override readonly name = "PublishRejected";
  readonly reason: "returned" | "nack" | "timeout" | "error";
  constructor(reason: PublishRejected["reason"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** rabbitmq-client emits `basic.return` from setImmediate; one more turn lets it run first. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

export function createBrokerPublisher(
  conn: Connection,
  opts: TopologyOptions = {},
): BrokerPublisher {
  // message id -> returned? Only ids of publishes still in flight are kept.
  const inFlight = new Map<string, { returned: ReturnedMessage | null }>();
  const publisher: Publisher = conn.createPublisher({
    confirm: true,
    maxAttempts: 1,
    // Redeclared on every (re)connect of the publisher's channel; idempotent.
    ...topology(opts),
  });
  // Not the `onReturn` prop: rabbitmq-client 5.2 declares it but never calls it.
  publisher.on("basic.return", (msg: ReturnedMessage) => {
    const entry = msg.messageId === undefined ? undefined : inFlight.get(msg.messageId);
    if (entry) entry.returned = msg;
  });

  async function publishConfirmed(
    target: PublishTarget,
    body: unknown,
    options: PublishOptions = {},
  ): Promise<void> {
    const messageId = randomUUID();
    const entry: { returned: ReturnedMessage | null } = { returned: null };
    inFlight.set(messageId, entry);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new PublishRejected("timeout", `no confirm within ${timeoutMs} ms`)),
        timeoutMs,
      );
    });
    const confirmed = (async () => {
      try {
        await publisher.send(
          {
            exchange: target.exchange ?? EXCHANGE,
            routingKey: target.routingKey,
            mandatory: true,
            durable: true,
            contentType: "application/json",
            messageId,
            ...(options.headers === undefined ? {} : { headers: { ...options.headers } }),
          },
          body,
        );
      } catch (e) {
        const nack = e instanceof AMQPError && e.code === "NACK";
        throw new PublishRejected(nack ? "nack" : "error", `publish failed: ${String(e)}`, {
          cause: e,
        });
      }
      // The broker sends basic.return before the confirm for an unroutable mandatory message.
      await nextTurn();
      if (entry.returned) {
        const r = entry.returned;
        throw new PublishRejected(
          "returned",
          `returned by the broker: ${r.replyCode} ${r.replyText} (${r.exchange}/${r.routingKey})`,
        );
      }
    })();
    confirmed.catch(() => {}); // may settle after the timeout won the race
    try {
      await Promise.race([confirmed, timeout]);
    } finally {
      clearTimeout(timer);
      inFlight.delete(messageId);
    }
    await options.afterConfirm?.();
  }

  return {
    publishConfirmed,
    async publishBatch(msg, options) {
      const body = BatchMessage.parse(msg);
      const routingKey = ROUTING_KEYS[DELIVERY_QUEUES[body.channel]];
      await publishConfirmed({ routingKey }, body, options);
    },
    async publishReceipt(receipt, options) {
      const body = ReceiptMessage.parse(receipt);
      await publishConfirmed({ routingKey: RECEIPT_ROUTING_KEY }, body, options);
    },
    close: () => publisher.close(),
  };
}
