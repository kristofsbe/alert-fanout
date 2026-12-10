// Fake-provider contract: the wire format between channel workers and a fake SMS, email or
// push provider, the receipts it sends back, and the ledger the proof scenarios use as oracle.
// Prose version: docs/fake-provider-contract.md.
import { z } from "zod";
import { Channel } from "./alerts.ts";

/** keyed: the provider deduplicates on Idempotency-Key. unkeyed: it does not (most SMS/email APIs). */
export const ProviderMode = z.enum(["keyed", "unkeyed"]);
export type ProviderMode = z.infer<typeof ProviderMode>;

/** Hex SHA-256 of (alert, resident, channel). Sent as `Idempotency-Key` and echoed as `clientReference`. */
export const DeliveryKeyHex = z.string().regex(/^[0-9a-f]{64}$/);

// ---- POST /v1/messages -------------------------------------------------------------------
// Header `Idempotency-Key: <DeliveryKeyHex>` is required in both modes (in unkeyed mode the
// provider ignores it for deduplication; the ledger still records it for the oracle).

export const SendMessageRequest = z.strictObject({
  channel: Channel,
  to: z.string().min(1).max(320),
  title: z.string().min(1).max(120),
  body: z.string().min(1).max(1000),
  /** Passed through to every receipt; never used for deduplication. */
  clientReference: DeliveryKeyHex,
});
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;

/**
 * 202: accepted now. 200 with `replayed: true`: keyed mode, the key was accepted before; the
 * original providerMessageId is returned and no second acceptance is recorded.
 */
export const SendMessageAccepted = z.strictObject({
  providerMessageId: z.string().min(1),
  acceptedAt: z.iso.datetime(),
  replayed: z.boolean(),
});
export type SendMessageAccepted = z.infer<typeof SendMessageAccepted>;

/**
 * Error responses. 400 invalid request, 409 keyed mode: the same key with a different payload,
 * 429 rate limited (header Retry-After, seconds), 503 failed before acceptance (nothing recorded).
 * A 500, a reset connection or a timeout is ambiguous: the message may or may not be accepted.
 */
export const SendMessageError = z.strictObject({
  error: z.enum(["invalid_request", "key_conflict", "rate_limited", "unavailable", "internal"]),
  retryAfterSeconds: z.number().int().nonnegative().optional(),
});
export type SendMessageError = z.infer<typeof SendMessageError>;

// ---- Receipts (provider -> POST {receiptUrl}) --------------------------------------------

/** Ordered: accepted < sent < (delivered | failed). Terminal statuses never change. */
export const ReceiptStatus = z.enum(["sent", "delivered", "failed"]);
export type ReceiptStatus = z.infer<typeof ReceiptStatus>;
export const TERMINAL_STATUSES = [
  "delivered",
  "failed",
] as const satisfies readonly ReceiptStatus[];

export const Receipt = z.strictObject({
  /** Same id on every redelivery of the same receipt. */
  receiptId: z.string().min(1),
  providerMessageId: z.string().min(1),
  clientReference: DeliveryKeyHex,
  channel: Channel,
  status: ReceiptStatus,
  /** 1 = sent, 2 = terminal. A lower sequence arriving later is stale. */
  sequence: z.number().int().min(1).max(2),
  occurredAt: z.iso.datetime(),
});
export type Receipt = z.infer<typeof Receipt>;

// ---- Ledger: GET /v1/ledger (oracle, test-only) ------------------------------------------

export const AttemptResult = z.enum([
  "accepted",
  "replayed",
  "key_conflict",
  "rate_limited",
  "failed_before_accept",
  "accepted_then_failed",
  "accepted_then_hung",
  "invalid",
]);
export type AttemptResult = z.infer<typeof AttemptResult>;

export const LedgerAttempt = z.strictObject({
  seq: z.number().int().positive(),
  at: z.iso.datetime(),
  idempotencyKey: z.string().nullable(),
  clientReference: z.string().nullable(),
  result: AttemptResult,
  providerMessageId: z.string().nullable(),
});

export const LedgerAcceptance = z.strictObject({
  providerMessageId: z.string(),
  clientReference: DeliveryKeyHex,
  idempotencyKey: DeliveryKeyHex,
  channel: Channel,
  to: z.string(),
  acceptedAt: z.iso.datetime(),
  /** The one authoritative outcome, fixed at acceptance (seeded). Null: no receipt will ever say. */
  terminalStatus: z.enum(TERMINAL_STATUSES).nullable(),
  /** Receipt ids emitted so far, in emission order (duplicates included). */
  receiptsEmitted: z.array(z.string()),
});
export type LedgerAcceptance = z.infer<typeof LedgerAcceptance>;

export const Ledger = z.strictObject({
  mode: ProviderMode,
  channel: Channel,
  seed: z.number().int(),
  attempts: z.array(LedgerAttempt),
  acceptances: z.array(LedgerAcceptance),
  pendingReceipts: z.number().int().nonnegative(),
});
export type Ledger = z.infer<typeof Ledger>;

// ---- Control: POST /v1/_control (test-only) ----------------------------------------------

const Rate = z.number().min(0).max(1);

export const ChaosConfig = z.strictObject({
  /** Provider-side quota: messages per second accepted; excess gets 429. */
  ratePerSecond: z.number().positive(),
  burst: z.number().int().positive(),
  latencyMs: z.strictObject({
    min: z.number().int().nonnegative(),
    max: z.number().int().nonnegative(),
  }),
  failBeforeAccept: Rate,
  /** Accept (ledger entry), then answer 500: the caller cannot know it was accepted. */
  failAfterAccept: Rate,
  /** Accept, then hold the response for `hangMs` (longer than any client timeout). */
  hangAfterAccept: Rate,
  hangMs: z.number().int().nonnegative(),
  /** Share of acceptances whose terminal outcome is `failed`; the rest are `delivered`. */
  terminalFailed: Rate,
  /** Share of acceptances that never get any receipt. */
  noReceipt: Rate,
  /** Share of receipts emitted twice or more. */
  duplicateReceipt: Rate,
  /** Share of messages whose `sent` receipt is emitted after the terminal one. */
  reorderReceipts: Rate,
  receiptDelayMs: z.strictObject({
    min: z.number().int().nonnegative(),
    max: z.number().int().nonnegative(),
  }),
});
export type ChaosConfig = z.infer<typeof ChaosConfig>;

export const ControlRequest = z.strictObject({
  mode: ProviderMode.optional(),
  seed: z.number().int().optional(),
  chaos: ChaosConfig.partial().optional(),
  receiptUrl: z.url().optional(),
  /** Pause or resume receipt emission (to hold receipts back while a worker is killed). */
  receiptsPaused: z.boolean().optional(),
  /** Clears the ledger and pending receipts. */
  reset: z.boolean().optional(),
});
export type ControlRequest = z.infer<typeof ControlRequest>;
