// Attempt state of one delivery: the table in docs/design.md, "Attempt".
import { assertNever, err, ok, type Result } from "./brand.ts";
import type { ProviderClass } from "./provider-result.ts";

export type ProviderMode = "keyed" | "unkeyed";

/**
 * `uncertain`: some earlier attempt may have been accepted (an ambiguous result, or a reaped
 * lease). It never goes back to false. `unknown` is always uncertain, `failed` never is: the
 * system must not report `failed` for a key the provider may have accepted.
 */
export type AttemptState =
  | { readonly status: "queued"; readonly attemptNo: number; readonly uncertain: boolean }
  | {
      readonly status: "sending";
      readonly attemptNo: number;
      readonly uncertain: boolean;
      readonly leaseUntilMs: number;
    }
  | { readonly status: "accepted"; readonly attemptNo: number }
  | { readonly status: "failed"; readonly attemptNo: number; readonly reason: FailReason }
  | { readonly status: "unknown"; readonly attemptNo: number };

export type AttemptStatus = AttemptState["status"];
export type FailReason = "rejected" | "attempts_exhausted";

/**
 * A late worker 2xx is a `provider_result` with `accepted` that finds the attempt `unknown(n)`
 * (the reaper got there first). A receipt carries no attempt number.
 */
export type AttemptEvent =
  | { readonly type: "claim"; readonly attemptNo: number; readonly leaseUntilMs: number }
  | { readonly type: "provider_result"; readonly attemptNo: number; readonly result: ProviderClass }
  | { readonly type: "lease_expired"; readonly attemptNo: number }
  | { readonly type: "receipt_correlated" };

export type AttemptContext = {
  readonly mode: ProviderMode;
  /** Attempts allowed in total; attempt numbers run 1..maxAttempts. */
  readonly maxAttempts: number;
  readonly nowMs: number;
  /** The delivery already has an outcome from a receipt: the provider accepted it. */
  readonly hasOutcome: boolean;
};

export type AttemptRejection =
  | { readonly kind: "stale_attempt"; readonly current: number; readonly got: number }
  | {
      readonly kind: "illegal_transition";
      readonly from: AttemptStatus;
      readonly event: AttemptEvent["type"];
    }
  | { readonly kind: "lease_active"; readonly leaseUntilMs: number };

export const initialAttempt: AttemptState = { status: "queued", attemptNo: 1, uncertain: false };

export function nextAttempt(
  state: AttemptState,
  event: AttemptEvent,
  ctx: AttemptContext,
): Result<AttemptState, AttemptRejection> {
  const illegal = err({
    kind: "illegal_transition",
    from: state.status,
    event: event.type,
  } as const);
  if (event.type !== "receipt_correlated") {
    if (event.attemptNo < state.attemptNo) {
      return err({ kind: "stale_attempt", current: state.attemptNo, got: event.attemptNo });
    }
    if (event.attemptNo > state.attemptNo) return illegal;
  }
  const n = state.attemptNo;

  switch (event.type) {
    case "claim":
      if (state.status !== "queued") return illegal;
      return ok({
        status: "sending",
        attemptNo: n,
        uncertain: state.uncertain,
        leaseUntilMs: event.leaseUntilMs,
      });

    case "provider_result":
      if (state.status === "unknown" && event.result === "accepted")
        return ok({ status: "accepted", attemptNo: n });
      if (state.status !== "sending") return illegal;
      // A receipt already proves the provider accepted this key: whatever this attempt saw, it is accepted.
      if (ctx.hasOutcome) return ok({ status: "accepted", attemptNo: n });
      switch (event.result) {
        case "accepted":
          return ok({ status: "accepted", attemptNo: n });
        case "definite_reject":
          return ok(giveUp(n, state.uncertain, "rejected", ctx));
        case "retryable":
          return ok(retry(n, state.uncertain, ctx));
        case "mode_mismatch":
          // Not sent (the provider refused before accepting): like retryable. The worker stops.
          return ok(retry(n, state.uncertain, ctx));
        case "ambiguous":
          return ok(ctx.mode === "keyed" ? retry(n, true, ctx) : unknownOrAccepted(n, ctx));
        case "key_conflict":
          // The key already has an acceptance, maybe for another payload: never retried.
          return ok(unknownOrAccepted(n, ctx));
        default:
          return assertNever(event.result);
      }

    case "lease_expired":
      if (state.status !== "sending") return illegal;
      if (ctx.nowMs < state.leaseUntilMs)
        return err({ kind: "lease_active", leaseUntilMs: state.leaseUntilMs });
      if (ctx.hasOutcome) return ok({ status: "accepted", attemptNo: n });
      // The worker may have sent before it stopped: the attempt is uncertain from here on.
      return ok(ctx.mode === "keyed" ? retry(n, true, ctx) : unknownOrAccepted(n, ctx));

    case "receipt_correlated":
      return state.status === "unknown" ? ok({ status: "accepted", attemptNo: n }) : illegal;

    default:
      return assertNever(event);
  }
}

/** Next attempt with the same key, or give up past maxAttempts (this also bounds a poison delivery). */
function retry(n: number, uncertain: boolean, ctx: AttemptContext): AttemptState {
  if (n < ctx.maxAttempts) return { status: "queued", attemptNo: n + 1, uncertain };
  return giveUp(n, uncertain, "attempts_exhausted", ctx);
}

function giveUp(
  n: number,
  uncertain: boolean,
  reason: FailReason,
  ctx: AttemptContext,
): AttemptState {
  return uncertain ? unknownOrAccepted(n, ctx) : { status: "failed", attemptNo: n, reason };
}

/** A receipt already proves acceptance, so a move to `unknown` with an outcome lands on `accepted`. */
function unknownOrAccepted(n: number, ctx: AttemptContext): AttemptState {
  return ctx.hasOutcome
    ? { status: "accepted", attemptNo: n }
    : { status: "unknown", attemptNo: n };
}

const RANK: Readonly<Record<AttemptStatus, number>> = {
  queued: 0,
  sending: 1,
  unknown: 2,
  accepted: 3,
  failed: 3,
};

/** Position in the total order `(attemptNo, rank)` that every attempt write must move forward in. */
export function attemptOrder(state: AttemptState): readonly [attemptNo: number, rank: number] {
  return [state.attemptNo, RANK[state.status]];
}

/** Negative, zero or positive as `a` is before, level with or after `b` in `(attemptNo, rank)`. */
export function compareAttempt(a: AttemptState, b: AttemptState): number {
  const [an, ar] = attemptOrder(a);
  const [bn, br] = attemptOrder(b);
  return an !== bn ? an - bn : ar - br;
}

export function isTerminalAttempt(state: AttemptState): boolean {
  return state.status === "accepted" || state.status === "failed";
}
