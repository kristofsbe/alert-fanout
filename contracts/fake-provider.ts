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

// ---- GET /v1/health -----------------------------------------------------------------------

/** The provider's live channel and mode. A worker checks both at startup and refuses to run on a mismatch. */
export const ProviderHealth = z.strictObject({
  status: z.literal("ok"),
  channel: Channel,
  mode: ProviderMode,
});
export type ProviderHealth = z.infer<typeof ProviderHealth>;

// ---- POST /v1/messages -------------------------------------------------------------------
// Header `Idempotency-Key: <DeliveryKeyHex>` is required in both modes (in unkeyed mode the
// provider ignores it for deduplication; the ledger still records it for the oracle).
// Header `Expected-Provider-Mode: <ProviderMode>` is required: the mode the sender relies on. A
// missing or different value gets `412 mode_mismatch` before anything else is checked, and
// nothing is accepted.

/** Lower case, as Hono and fetch report header names. */
export const EXPECTED_MODE_HEADER = "expected-provider-mode";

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
 * Error body. Only the pairs in `PROVES_NO_NEW_ACCEPTANCE` prove that this attempt added no
 * acceptance, and only when the body parses with this schema (it carries the ledger's attemptSeq,
 * so an intermediary's 4xx/5xx page never qualifies). Everything else is uncertain, including
 * 409 key_conflict: in keyed mode it means the key already has an acceptance.
 * 412 mode_mismatch: the sender's expected mode is missing or is not the provider's live mode.
 */
export const SendMessageError = z.strictObject({
  error: z.enum([
    "invalid_request",
    "mode_mismatch",
    "key_conflict",
    "rate_limited",
    "unavailable",
    "internal",
  ]),
  /** Sequence of the provider's ledger attempt that produced this response. */
  attemptSeq: z.number().int().positive(),
  retryAfterSeconds: z.number().int().nonnegative().optional(),
  /** Set with mode_mismatch: the provider's live mode. */
  providerMode: ProviderMode.optional(),
});
export type SendMessageError = z.infer<typeof SendMessageError>;

/** HTTP status → the `error` value that, together, prove this attempt added no acceptance. */
export const PROVES_NO_NEW_ACCEPTANCE = {
  400: "invalid_request",
  412: "mode_mismatch",
  429: "rate_limited",
  503: "unavailable",
} as const satisfies Partial<Record<number, SendMessageError["error"]>>;

// ---- Receipts (provider -> POST {receiptUrl}) --------------------------------------------

/** Ordered: accepted < sent < (delivered | failed). Terminal statuses never change. */
export const ReceiptStatus = z.enum(["sent", "delivered", "failed"]);
export type ReceiptStatus = z.infer<typeof ReceiptStatus>;
export const TERMINAL_STATUSES = [
  "delivered",
  "failed",
] as const satisfies readonly ReceiptStatus[];

const ReceiptBase = {
  /** Unique per provider instance (one per channel); the same id on every redelivery. */
  receiptId: z.string().min(1),
  providerMessageId: z.string().min(1),
  clientReference: DeliveryKeyHex,
  channel: Channel,
  occurredAt: z.iso.datetime(),
};

/** `sent` always has sequence 1, a terminal status sequence 2. A lower sequence arriving later is stale. */
export const Receipt = z.discriminatedUnion("status", [
  z.strictObject({ ...ReceiptBase, status: z.literal("sent"), sequence: z.literal(1) }),
  z.strictObject({ ...ReceiptBase, status: z.literal("delivered"), sequence: z.literal(2) }),
  z.strictObject({ ...ReceiptBase, status: z.literal("failed"), sequence: z.literal(2) }),
]);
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
  "mode_mismatch",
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
const Range = z
  .strictObject({ min: z.number().int().nonnegative(), max: z.number().int().nonnegative() })
  .refine((r) => r.min <= r.max, "min must be <= max");

const ChaosShape = z.strictObject({
  /** Provider-side quota: messages per second accepted; excess gets 429. */
  ratePerSecond: z.number().positive(),
  burst: z.number().int().positive(),
  latencyMs: Range,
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
  receiptDelayMs: Range,
});
/** A full chaos config. Validate the merged result (defaults + partial overrides) with this. */
export const ChaosConfig = ChaosShape.superRefine((c, ctx) => {
  if (c.hangAfterAccept > 0 && c.hangMs <= 0) {
    ctx.addIssue({
      code: "custom",
      path: ["hangMs"],
      message: "hangMs must be > 0 when hangAfterAccept > 0",
    });
  }
  if (c.failBeforeAccept + c.failAfterAccept + c.hangAfterAccept > 1) {
    ctx.addIssue({
      code: "custom",
      path: ["failBeforeAccept"],
      message: "failure rates must sum to <= 1",
    });
  }
});
export type ChaosConfig = z.infer<typeof ChaosConfig>;

export const ControlRequest = z.strictObject({
  mode: ProviderMode.optional(),
  seed: z.number().int().optional(),
  /** Partial override; the provider validates the merged config with `ChaosConfig`. */
  chaos: ChaosShape.partial().optional(),
  receiptUrl: z.url().optional(),
  /** Pause or resume receipt emission (to hold receipts back while a worker is killed). */
  receiptsPaused: z.boolean().optional(),
  /** Clears the ledger and pending receipts. */
  reset: z.boolean().optional(),
});
export type ControlRequest = z.infer<typeof ControlRequest>;
