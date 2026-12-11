// Message bodies on the broker. Parsed with Zod on both sides: the publisher refuses to send an
// invalid body, the consumer dead-letters one it cannot parse.
import { z } from "zod";
import { Channel } from "../../contracts/alerts.ts";
import { Receipt } from "../../contracts/fake-provider.ts";

/** One outbox batch (`batches.id`, a bigint sequence that stays a safe integer). */
export const BatchMessage = z.strictObject({
  batchId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  alertId: z.uuid(),
  channel: Channel,
});
export type BatchMessage = z.infer<typeof BatchMessage>;

/** A provider receipt as the API received it (the contract schema, unchanged). */
export const ReceiptMessage = Receipt;
export type ReceiptMessage = Receipt;
