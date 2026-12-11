// Fake-provider ledger: the whole state of one fake provider, pure and synchronous (no I/O).
// The proof scenarios count acceptances here, not in the alert-fanout database.
//
// Randomness: one PRNG per ledger, seeded from `seed` (re-seeded on reset or a new seed).
// Draw order, so a seed replays exactly for the same request sequence and clock:
//   - A request that fails validation (wrong expected mode included) or gets 429 draws nothing.
//   - Every other send draws 4 values, in this order:
//       r0 latency (ms in latencyMs), r1 failBeforeAccept, r2 failAfterAccept, r3 hangAfterAccept.
//   - A send that creates a new acceptance then draws 9 more, in this order:
//       a0 noReceipt, a1 terminalFailed, a2 reorderReceipts, a3 delay of the first receipt,
//       a4 delay of the second receipt after the first, a5 duplicate `sent`,
//       a6 duplicate terminal, a7 extra delay of the `sent` copy, a8 extra delay of the terminal copy.
//   The counts are fixed (a draw is made even when its value is not used), so a change in one
//   rate never shifts the draws of later requests.
import { createHash } from "node:crypto";
import type { Channel } from "../../contracts/alerts.ts";
import {
  ChaosConfig,
  type AttemptResult,
  type ControlRequest,
  type Ledger,
  type LedgerAcceptance,
  type ProviderMode,
  type Receipt,
  type SendMessageAccepted,
  type SendMessageRequest,
} from "../../contracts/fake-provider.ts";

/** No chaos: every send is accepted at once, receipts go out immediately, quota is generous. */
export const DEFAULT_CHAOS: ChaosConfig = {
  ratePerSecond: 10_000,
  burst: 10_000,
  latencyMs: { min: 0, max: 0 },
  failBeforeAccept: 0,
  failAfterAccept: 0,
  hangAfterAccept: 0,
  hangMs: 30_000,
  terminalFailed: 0,
  noReceipt: 0,
  duplicateReceipt: 0,
  reorderReceipts: 0,
  receiptDelayMs: { min: 0, max: 0 },
};

/** mulberry32: small, fast, deterministic. Returns values in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type RngFactory = (seed: number) => () => number;

/** A partial chaos config, as accepted by `POST /v1/_control` and `CHAOS_JSON`. */
export type ChaosPatch = NonNullable<ControlRequest["chaos"]>;

export type LedgerAttempt = Ledger["attempts"][number];

/** Result of one send. The app turns it into the HTTP response after `delayMs`. */
export type SendDecision = { attemptSeq: number; delayMs: number } & (
  | { result: "accepted" | "replayed" | "accepted_then_hung"; accepted: SendMessageAccepted }
  | { result: "accepted_then_failed"; providerMessageId: string }
  | { result: "key_conflict" | "failed_before_accept" }
  | { result: "rate_limited"; retryAfterSeconds: number }
);

/** One planned emission of a receipt. A duplicate is a second copy with the same receipt. */
export type ScheduledReceipt = {
  copyId: string;
  receipt: Receipt;
  dueAtMs: number;
  /** Tie-break for equal due times: planning order. */
  order: number;
};

type Pending = ScheduledReceipt & { inFlight: boolean; tries: number };

export type ProviderConfig = {
  channel: Channel;
  mode: ProviderMode;
  seed: number;
  chaos: ChaosConfig;
  receiptUrl: string | null;
  receiptsPaused: boolean;
};

export type LedgerInit = {
  channel: Channel;
  mode: ProviderMode;
  seed: number;
  chaos?: ChaosPatch;
  receiptUrl?: string;
  rng?: RngFactory;
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function payloadHash(req: SendMessageRequest): string {
  return createHash("sha256")
    .update(JSON.stringify([req.channel, req.to, req.title, req.body, req.clientReference]))
    .digest("hex");
}

/** Applies a partial override and validates the merged config (ranges, hangMs, rate sum). */
export function mergeChaos(base: ChaosConfig, patch: ChaosPatch | undefined) {
  const merged: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch ?? {})) if (v !== undefined) merged[k] = v;
  return ChaosConfig.safeParse(merged);
}

export type ControlResult =
  | { ok: true }
  | { ok: false; issues: { path: string; message: string }[] };

export class FakeLedger {
  readonly #rngFactory: RngFactory;
  #config: ProviderConfig;
  #rng: () => number;
  /** Bumped on reset so provider message ids (and receipt ids) never repeat within a process. */
  #generation = 0;
  #attempts: LedgerAttempt[] = [];
  #acceptances = new Map<string, LedgerAcceptance>();
  /** Idempotency-Key -> first acceptance and its payload hash. */
  #keyIndex = new Map<string, { providerMessageId: string; acceptedAt: string; hash: string }>();
  #pending = new Map<string, Pending>();
  #planned: ScheduledReceipt[] = [];
  #nextMessage = 1;
  #nextOrder = 1;
  #bucket: { tokens: number; lastMs: number } | null = null;

  /** Throws if the merged chaos config is invalid (main.ts validates CHAOS_JSON first). */
  constructor(init: LedgerInit) {
    const chaos = mergeChaos(DEFAULT_CHAOS, init.chaos);
    if (!chaos.success) throw new Error(`invalid chaos config: ${chaos.error.message}`);
    this.#rngFactory = init.rng ?? mulberry32;
    this.#config = {
      channel: init.channel,
      mode: init.mode,
      seed: init.seed,
      chaos: chaos.data,
      receiptUrl: init.receiptUrl ?? null,
      receiptsPaused: false,
    };
    this.#rng = this.#rngFactory(init.seed);
  }

  get config(): Readonly<ProviderConfig> {
    return this.#config;
  }

  // ---- sends ---------------------------------------------------------------------------

  /** Records a request that failed header or body validation. Draws nothing. Returns its seq. */
  recordInvalid(
    idempotencyKey: string | null,
    clientReference: string | null,
    nowMs: number,
  ): number {
    return this.#attempt(nowMs, idempotencyKey, clientReference, "invalid", null);
  }

  /**
   * Records a send whose expected mode was missing or not the live mode. Draws nothing, takes no
   * quota token, accepts nothing. Returns its seq.
   */
  recordModeMismatch(idempotencyKey: string | null, nowMs: number): number {
    return this.#attempt(nowMs, idempotencyKey, null, "mode_mismatch", null);
  }

  /**
   * Handles one valid send in a single synchronous step: quota, chaos draws, keyed lookup,
   * acceptance and key index. A concurrent send of the same key either sees this acceptance
   * or is the first one.
   */
  send(idempotencyKey: string, req: SendMessageRequest, nowMs: number): SendDecision {
    const ref = req.clientReference;
    const chaos = this.#config.chaos;

    const retryAfterSeconds = this.#takeToken(nowMs);
    if (retryAfterSeconds !== null) {
      const attemptSeq = this.#attempt(nowMs, idempotencyKey, ref, "rate_limited", null);
      return { result: "rate_limited", attemptSeq, delayMs: 0, retryAfterSeconds };
    }

    const latency = this.#between(chaos.latencyMs); // r0
    const failBefore = this.#rng() < chaos.failBeforeAccept; // r1
    const failAfter = this.#rng() < chaos.failAfterAccept; // r2
    const hang = this.#rng() < chaos.hangAfterAccept; // r3

    if (failBefore) {
      const attemptSeq = this.#attempt(nowMs, idempotencyKey, ref, "failed_before_accept", null);
      return { result: "failed_before_accept", attemptSeq, delayMs: latency };
    }

    const hash = payloadHash(req);
    if (this.#config.mode === "keyed") {
      const prior = this.#keyIndex.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.hash !== hash) {
          const attemptSeq = this.#attempt(nowMs, idempotencyKey, ref, "key_conflict", null);
          return { result: "key_conflict", attemptSeq, delayMs: latency };
        }
        const pm = prior.providerMessageId;
        const attemptSeq = this.#attempt(nowMs, idempotencyKey, ref, "replayed", pm);
        return {
          result: "replayed",
          attemptSeq,
          delayMs: latency,
          accepted: {
            providerMessageId: prior.providerMessageId,
            acceptedAt: prior.acceptedAt,
            replayed: true,
          },
        };
      }
    }

    const acceptance = this.#accept(idempotencyKey, req, hash, nowMs);
    const id = acceptance.providerMessageId;
    const accepted = { providerMessageId: id, acceptedAt: acceptance.acceptedAt, replayed: false };
    if (failAfter) {
      const attemptSeq = this.#attempt(nowMs, idempotencyKey, ref, "accepted_then_failed", id);
      return {
        result: "accepted_then_failed",
        attemptSeq,
        delayMs: latency,
        providerMessageId: id,
      };
    }
    if (hang) {
      const attemptSeq = this.#attempt(nowMs, idempotencyKey, ref, "accepted_then_hung", id);
      const delayMs = latency + chaos.hangMs;
      return { result: "accepted_then_hung", attemptSeq, delayMs, accepted };
    }
    const attemptSeq = this.#attempt(nowMs, idempotencyKey, ref, "accepted", id);
    return { result: "accepted", attemptSeq, delayMs: latency, accepted };
  }

  // ---- control -------------------------------------------------------------------------

  /** Applies a control request, or nothing at all if the merged chaos config is invalid. */
  control(req: ControlRequest): ControlResult {
    const chaos = mergeChaos(this.#config.chaos, req.chaos);
    if (!chaos.success) {
      const issues = chaos.error.issues.map((i) => ({
        path: ["chaos", ...i.path.map(String)].join("."),
        message: i.message,
      }));
      return { ok: false, issues };
    }
    const c = this.#config;
    if (req.reset === true) {
      this.#generation += 1;
      this.#attempts = [];
      this.#acceptances.clear();
      this.#keyIndex.clear();
      this.#pending.clear();
      this.#planned = [];
      this.#nextMessage = 1;
      this.#nextOrder = 1;
      this.#bucket = null;
    }
    this.#config = {
      ...c,
      mode: req.mode ?? c.mode,
      seed: req.seed ?? c.seed,
      chaos: chaos.data,
      receiptUrl: req.receiptUrl ?? c.receiptUrl,
      receiptsPaused: req.receiptsPaused ?? c.receiptsPaused,
    };
    if (req.reset === true || req.seed !== undefined)
      this.#rng = this.#rngFactory(this.#config.seed);
    if (this.#bucket !== null) {
      this.#bucket.tokens = Math.min(this.#bucket.tokens, this.#config.chaos.burst);
    }
    return { ok: true };
  }

  // ---- receipts ------------------------------------------------------------------------

  /** Copies due at `nowMs` and not in flight, in emission order. Marks them in flight. */
  takeDueReceipts(nowMs: number): ScheduledReceipt[] {
    const due = [...this.#pending.values()]
      .filter((p) => !p.inFlight && p.dueAtMs <= nowMs)
      .sort((a, b) => a.dueAtMs - b.dueAtMs || a.order - b.order);
    for (const p of due) p.inFlight = true;
    return due.map(({ copyId, receipt, dueAtMs, order }) => ({ copyId, receipt, dueAtMs, order }));
  }

  /** The receiver answered 2xx: the copy is emitted. Ignored for a copy cleared by reset. */
  receiptDelivered(copyId: string): void {
    const p = this.#pending.get(copyId);
    if (p === undefined) return;
    this.#pending.delete(copyId);
    this.#acceptances.get(p.receipt.providerMessageId)?.receiptsEmitted.push(p.receipt.receiptId);
  }

  /** Non-2xx or network error: try again at `retryAtMs`. Returns the number of tries so far. */
  receiptFailed(copyId: string, retryAtMs: number): number {
    const p = this.#pending.get(copyId);
    if (p === undefined) return 0;
    p.inFlight = false;
    p.tries += 1;
    p.dueAtMs = retryAtMs;
    return p.tries;
  }

  /** Puts a taken copy back unchanged (emission paused mid-batch). */
  releaseReceipt(copyId: string): void {
    const p = this.#pending.get(copyId);
    if (p !== undefined) p.inFlight = false;
  }

  /** False once the copy was emitted or cleared by a reset. */
  isPending(copyId: string): boolean {
    return this.#pending.has(copyId);
  }

  /** Tries made so far for a pending copy (0 if none or not pending). */
  receiptTries(copyId: string): number {
    return this.#pending.get(copyId)?.tries ?? 0;
  }

  get pendingReceipts(): number {
    return this.#pending.size;
  }

  /** Every receipt copy planned since the last reset, in planning order (test oracle). */
  plannedReceipts(): ScheduledReceipt[] {
    return this.#planned.map((p) => ({ ...p }));
  }

  // ---- ledger view ---------------------------------------------------------------------

  snapshot(): Ledger {
    return {
      mode: this.#config.mode,
      channel: this.#config.channel,
      seed: this.#config.seed,
      attempts: this.#attempts.map((a) => ({ ...a })),
      acceptances: [...this.#acceptances.values()].map((a) => ({
        ...a,
        receiptsEmitted: [...a.receiptsEmitted],
      })),
      pendingReceipts: this.#pending.size,
    };
  }

  // ---- internals -----------------------------------------------------------------------

  #attempt(
    nowMs: number,
    idempotencyKey: string | null,
    clientReference: string | null,
    result: AttemptResult,
    providerMessageId: string | null,
  ): number {
    const seq = this.#attempts.length + 1;
    this.#attempts.push({
      seq,
      at: iso(nowMs),
      idempotencyKey,
      clientReference,
      result,
      providerMessageId,
    });
    return seq;
  }

  /** One draw: an integer in [min, max] (max below min counts as min). */
  #between(range: { min: number; max: number }): number {
    const u = this.#rng();
    const span = Math.max(0, range.max - range.min);
    return range.min + Math.floor(u * (span + 1));
  }

  /** Token bucket. Returns null if a token was taken, else Retry-After in whole seconds. */
  #takeToken(nowMs: number): number | null {
    const { ratePerSecond, burst } = this.#config.chaos;
    const b = this.#bucket ?? { tokens: burst, lastMs: nowMs };
    const elapsed = Math.max(0, nowMs - b.lastMs);
    b.tokens = Math.min(burst, b.tokens + (elapsed * ratePerSecond) / 1000);
    b.lastMs = Math.max(b.lastMs, nowMs);
    this.#bucket = b;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return null;
    }
    return Math.max(1, Math.ceil((1 - b.tokens) / ratePerSecond));
  }

  #accept(
    idempotencyKey: string,
    req: SendMessageRequest,
    hash: string,
    nowMs: number,
  ): LedgerAcceptance {
    const c = this.#config;
    const n = this.#nextMessage++;
    const providerMessageId = `pm-${c.channel}-${c.seed}-${this.#generation}-${n}`;
    const acceptedAt = iso(nowMs);

    const noReceipt = this.#rng() < c.chaos.noReceipt; // a0
    const failed = this.#rng() < c.chaos.terminalFailed; // a1
    const reorder = this.#rng() < c.chaos.reorderReceipts; // a2
    const firstDelay = this.#between(c.chaos.receiptDelayMs); // a3
    const secondDelay = this.#between(c.chaos.receiptDelayMs); // a4
    const dupSent = this.#rng() < c.chaos.duplicateReceipt; // a5
    const dupTerminal = this.#rng() < c.chaos.duplicateReceipt; // a6
    const dupSentDelay = this.#between(c.chaos.receiptDelayMs); // a7
    const dupTerminalDelay = this.#between(c.chaos.receiptDelayMs); // a8

    const terminalStatus = noReceipt ? null : failed ? "failed" : "delivered";
    const acceptance: LedgerAcceptance = {
      providerMessageId,
      clientReference: req.clientReference,
      idempotencyKey,
      channel: c.channel,
      to: req.to,
      acceptedAt,
      terminalStatus,
      receiptsEmitted: [],
    };
    // Acceptance and key index in the same synchronous step.
    this.#acceptances.set(providerMessageId, acceptance);
    if (!this.#keyIndex.has(idempotencyKey)) {
      this.#keyIndex.set(idempotencyKey, { providerMessageId, acceptedAt, hash });
    }

    if (terminalStatus !== null) {
      const firstDue = nowMs + firstDelay;
      const secondDue = firstDue + secondDelay;
      const sentDue = reorder ? secondDue : firstDue;
      const terminalDue = reorder ? firstDue : secondDue;
      const sent: Receipt = {
        ...this.#receiptBase(acceptance, 1, sentDue),
        status: "sent",
        sequence: 1,
      };
      const terminal: Receipt = {
        ...this.#receiptBase(acceptance, 2, terminalDue),
        status: terminalStatus,
        sequence: 2,
      };
      if (reorder) {
        this.#plan(terminal, terminalDue, 0);
        this.#plan(sent, sentDue, 0);
      } else {
        this.#plan(sent, sentDue, 0);
        this.#plan(terminal, terminalDue, 0);
      }
      if (dupSent) this.#plan(sent, sentDue + dupSentDelay, 1);
      if (dupTerminal) this.#plan(terminal, terminalDue + dupTerminalDelay, 1);
    }
    return acceptance;
  }

  /** Receipt ids embed the provider message id, so they are unique per provider instance. */
  #receiptBase(a: LedgerAcceptance, sequence: 1 | 2, due: number) {
    return {
      receiptId: `${a.providerMessageId}-r${sequence}`,
      providerMessageId: a.providerMessageId,
      clientReference: a.clientReference,
      channel: a.channel,
      occurredAt: iso(due),
    };
  }

  #plan(receipt: Receipt, dueAtMs: number, copy: number): void {
    const s: ScheduledReceipt = {
      copyId: `${receipt.receiptId}#${copy}`,
      receipt,
      dueAtMs,
      order: this.#nextOrder++,
    };
    this.#planned.push(s);
    this.#pending.set(s.copyId, { ...s, inFlight: false, tries: 0 });
  }
}
