import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import {
  compareAttempt,
  isTerminalAttempt,
  nextAttempt,
  type AttemptContext,
  type AttemptEvent,
  type AttemptState,
} from "./attempt.ts";
import type { ProviderClass } from "./provider-result.ts";
import { fcParams } from "./testing/fc.ts";

const keyed: AttemptContext = { mode: "keyed", maxAttempts: 3, nowMs: 1_000, hasOutcome: false };
const unkeyed: AttemptContext = { ...keyed, mode: "unkeyed" };

const queued = (n: number, uncertain = false): AttemptState => ({
  status: "queued",
  attemptNo: n,
  uncertain,
});
const sending = (n: number, uncertain = false, leaseUntilMs = 500): AttemptState => ({
  status: "sending",
  attemptNo: n,
  uncertain,
  leaseUntilMs,
});
const result = (n: number, r: ProviderClass): AttemptEvent => ({
  type: "provider_result",
  attemptNo: n,
  result: r,
});
const expired = (n: number): AttemptEvent => ({ type: "lease_expired", attemptNo: n });
const receipt: AttemptEvent = { type: "receipt_correlated" };

const next = (s: AttemptState, e: AttemptEvent, ctx: AttemptContext) => {
  const r = nextAttempt(s, e, ctx);
  return r.ok ? r.value : r.error;
};

describe("nextAttempt: the design table", () => {
  it("queued(n) -> sending(n) on claim", () => {
    expect(next(queued(1), { type: "claim", attemptNo: 1, leaseUntilMs: 9 }, keyed)).toEqual(
      sending(1, false, 9),
    );
  });

  it("sending(n) -> accepted(n) on a 2xx", () => {
    expect(next(sending(2), result(2, "accepted"), unkeyed)).toEqual({
      status: "accepted",
      attemptNo: 2,
    });
  });

  it("sending(n) -> queued(n+1) on 429/503 with attempts left, in both modes", () => {
    expect(next(sending(1), result(1, "retryable"), keyed)).toEqual(queued(2));
    expect(next(sending(2), result(2, "retryable"), unkeyed)).toEqual(queued(3));
  });

  it("412 mode_mismatch: not sent, like 429/503; uncertainty is kept, never added", () => {
    expect(next(sending(1), result(1, "mode_mismatch"), keyed)).toEqual(queued(2));
    expect(next(sending(1), result(1, "mode_mismatch"), unkeyed)).toEqual(queued(2));
    expect(next(sending(2, true), result(2, "mode_mismatch"), keyed)).toEqual(queued(3, true));
  });

  it("keyed: sending(n) -> queued(n+1) on an ambiguous result, now uncertain", () => {
    expect(next(sending(1), result(1, "ambiguous"), keyed)).toEqual(queued(2, true));
  });

  it("sending(n) -> failed(n) on 400, or on 429/503 with no attempts left", () => {
    expect(next(sending(1), result(1, "definite_reject"), keyed)).toEqual({
      status: "failed",
      attemptNo: 1,
      reason: "rejected",
    });
    expect(next(sending(3), result(3, "retryable"), unkeyed)).toEqual({
      status: "failed",
      attemptNo: 3,
      reason: "attempts_exhausted",
    });
  });

  it("409 key_conflict: unknown in both modes, never retried", () => {
    expect(next(sending(1), result(1, "key_conflict"), keyed)).toEqual({
      status: "unknown",
      attemptNo: 1,
    });
    expect(next(sending(1), result(1, "key_conflict"), { ...keyed, hasOutcome: true })).toEqual({
      status: "accepted",
      attemptNo: 1,
    });
  });

  it("unkeyed: sending(n) -> unknown(n) on an ambiguous result (never resend)", () => {
    expect(next(sending(1), result(1, "ambiguous"), unkeyed)).toEqual({
      status: "unknown",
      attemptNo: 1,
    });
  });

  it("lease expired: keyed requeues as uncertain, unkeyed goes to unknown", () => {
    expect(next(sending(1), expired(1), keyed)).toEqual(queued(2, true));
    expect(next(sending(1), expired(1), unkeyed)).toEqual({ status: "unknown", attemptNo: 1 });
  });

  it("the reaper cannot expire a lease that is still active", () => {
    expect(next(sending(1, false, 2_000), expired(1), keyed)).toEqual({
      kind: "lease_active",
      leaseUntilMs: 2_000,
    });
  });

  it("unknown(n) -> accepted(n) on a correlated receipt or the worker's late 2xx", () => {
    const unknown: AttemptState = { status: "unknown", attemptNo: 2 };
    expect(next(unknown, receipt, unkeyed)).toEqual({ status: "accepted", attemptNo: 2 });
    expect(next(unknown, result(2, "accepted"), unkeyed)).toEqual({
      status: "accepted",
      attemptNo: 2,
    });
    expect(next(unknown, result(2, "retryable"), unkeyed)).toMatchObject({
      kind: "illegal_transition",
    });
  });

  it("rejects a write for an older attempt number", () => {
    expect(next(queued(3), result(2, "accepted"), keyed)).toEqual({
      kind: "stale_attempt",
      current: 3,
      got: 2,
    });
  });

  it("a move to unknown with an outcome becomes accepted", () => {
    const withOutcome = { ...unkeyed, hasOutcome: true };
    expect(next(sending(1), result(1, "ambiguous"), withOutcome)).toEqual({
      status: "accepted",
      attemptNo: 1,
    });
    expect(next(sending(1), expired(1), withOutcome)).toEqual({ status: "accepted", attemptNo: 1 });
  });

  it("with an outcome, every result of a sending attempt and a reaped lease end accepted", () => {
    const accepted = (n: number) => ({ status: "accepted", attemptNo: n });
    for (const mode of [keyed, unkeyed]) {
      const ctx = { ...mode, hasOutcome: true };
      for (const r of [
        "accepted",
        "definite_reject",
        "mode_mismatch",
        "retryable",
        "ambiguous",
        "key_conflict",
      ] as const) {
        expect(next(sending(1), result(1, r), ctx)).toEqual(accepted(1));
        expect(next(sending(3, true), result(3, r), ctx)).toEqual(accepted(3));
      }
      expect(next(sending(1), expired(1), ctx)).toEqual(accepted(1));
    }
  });

  it("poison: a lease reaped at the last attempt does not requeue", () => {
    // Amended rule: the reaped worker may have sent, so the delivery ends unknown, not failed.
    expect(next(sending(3), expired(3), keyed)).toEqual({ status: "unknown", attemptNo: 3 });
  });

  it("amendment: never failed once uncertain", () => {
    expect(next(sending(2, true), result(2, "definite_reject"), keyed)).toEqual({
      status: "unknown",
      attemptNo: 2,
    });
    expect(next(sending(3, true), result(3, "retryable"), keyed)).toEqual({
      status: "unknown",
      attemptNo: 3,
    });
    expect(next(sending(3), result(3, "ambiguous"), keyed)).toEqual({
      status: "unknown",
      attemptNo: 3,
    });
  });

  it("a receipt does not move queued or sending (the worker's next write does)", () => {
    expect(next(sending(1), receipt, keyed)).toMatchObject({ kind: "illegal_transition" });
    expect(next(queued(2, true), receipt, keyed)).toMatchObject({ kind: "illegal_transition" });
  });
});

// ---- properties over arbitrary (state, event, ctx) ----------------------------------------

const MAX = 4;
const arbCtx = fc.record({
  mode: fc.constantFrom("keyed" as const, "unkeyed" as const),
  maxAttempts: fc.integer({ min: 1, max: MAX }),
  nowMs: fc.integer({ min: 0, max: 100 }),
  hasOutcome: fc.boolean(),
});

const arbState = (max: number): fc.Arbitrary<AttemptState> => {
  const n = fc.integer({ min: 1, max });
  return fc.oneof(
    fc.record({ status: fc.constant("queued" as const), attemptNo: n, uncertain: fc.boolean() }),
    fc.record({
      status: fc.constant("sending" as const),
      attemptNo: n,
      uncertain: fc.boolean(),
      leaseUntilMs: fc.integer({ min: 0, max: 100 }),
    }),
    fc.record({ status: fc.constant("accepted" as const), attemptNo: n }),
    fc.record({
      status: fc.constant("failed" as const),
      attemptNo: n,
      reason: fc.constantFrom("rejected" as const, "attempts_exhausted" as const),
    }),
    fc.record({ status: fc.constant("unknown" as const), attemptNo: n }),
  );
};

const arbEvent = (n: number): fc.Arbitrary<AttemptEvent> => {
  const attemptNo = fc.integer({ min: Math.max(0, n - 1), max: n + 1 });
  return fc.oneof(
    fc.record({
      type: fc.constant("claim" as const),
      attemptNo,
      leaseUntilMs: fc.integer({ min: 0, max: 100 }),
    }),
    fc.record({
      type: fc.constant("provider_result" as const),
      attemptNo,
      result: fc.constantFrom<ProviderClass>(
        "accepted",
        "definite_reject",
        "mode_mismatch",
        "retryable",
        "key_conflict",
        "ambiguous",
      ),
    }),
    fc.record({ type: fc.constant("lease_expired" as const), attemptNo }),
    fc.constant({ type: "receipt_correlated" as const }),
  );
};

const arbStep = arbCtx.chain((ctx) =>
  arbState(ctx.maxAttempts).chain((state) =>
    arbEvent(state.attemptNo).map((event) => ({ ctx, state, event })),
  ),
);

describe("nextAttempt: properties", () => {
  it("every allowed transition moves forward in (attemptNo, rank)", () => {
    fc.assert(
      fc.property(arbStep, ({ ctx, state, event }) => {
        const r = nextAttempt(state, event, ctx);
        return !r.ok || compareAttempt(r.value, state) > 0;
      }),
      fcParams(10_000),
    );
  });

  it("rejects every write carrying an older attempt number", () => {
    fc.assert(
      fc.property(arbStep, ({ ctx, state, event }) => {
        fc.pre(event.type !== "receipt_correlated" && event.attemptNo < state.attemptNo);
        const r = nextAttempt(state, event, ctx);
        return !r.ok && r.error.kind === "stale_attempt";
      }),
      fcParams(10_000),
    );
  });

  it("accepted and failed are terminal; unknown only moves to accepted", () => {
    fc.assert(
      fc.property(arbStep, ({ ctx, state, event }) => {
        const r = nextAttempt(state, event, ctx);
        if (isTerminalAttempt(state)) return !r.ok;
        if (state.status === "unknown") return !r.ok || r.value.status === "accepted";
        return true;
      }),
      fcParams(10_000),
    );
  });

  it("allows only the (state, event) pairs of the design table", () => {
    const table = new Set([
      "queued claim",
      "sending provider_result",
      "sending lease_expired",
      "unknown provider_result accepted",
      "unknown receipt_correlated",
    ]);
    fc.assert(
      fc.property(arbStep, ({ ctx, state, event }) => {
        const r = nextAttempt(state, event, ctx);
        const pair = `${state.status} ${event.type}`;
        const late2xx = event.type === "provider_result" ? `${pair} ${event.result}` : pair;
        return !r.ok || table.has(pair) || table.has(late2xx);
      }),
      fcParams(10_000),
    );
  });

  it("keeps the attempt number within maxAttempts (the poison bound)", () => {
    fc.assert(
      fc.property(arbStep, ({ ctx, state, event }) => {
        const r = nextAttempt(state, event, ctx);
        return !r.ok || r.value.attemptNo <= ctx.maxAttempts;
      }),
      fcParams(10_000),
    );
  });

  it("an ambiguous result in unkeyed mode, a reaped lease in unkeyed mode, or a 409 never leads to another send", () => {
    fc.assert(
      fc.property(arbStep, ({ ctx, state, event }) => {
        const uncertain =
          (ctx.mode === "unkeyed" && event.type === "lease_expired") ||
          (ctx.mode === "unkeyed" &&
            event.type === "provider_result" &&
            event.result === "ambiguous") ||
          (event.type === "provider_result" && event.result === "key_conflict");
        const r = nextAttempt(state, event, ctx);
        return !uncertain || !r.ok || r.value.status === "unknown" || r.value.status === "accepted";
      }),
      fcParams(10_000),
    );
  });

  it("never fails an uncertain delivery, never stays uncertain-free after doubt, never unknown with an outcome", () => {
    fc.assert(
      fc.property(arbStep, ({ ctx, state, event }) => {
        const r = nextAttempt(state, event, ctx);
        if (!r.ok) return true;
        const wasUncertain =
          (state.status === "queued" || state.status === "sending") && state.uncertain;
        if (wasUncertain && r.value.status === "failed") return false;
        if (
          wasUncertain &&
          (r.value.status === "queued" || r.value.status === "sending") &&
          !r.value.uncertain
        ) {
          return false;
        }
        // A receipt proves acceptance: a sending attempt with an outcome only ever ends accepted.
        if (ctx.hasOutcome && state.status === "sending" && r.value.status !== "accepted")
          return false;
        return !(ctx.hasOutcome && r.value.status === "unknown");
      }),
      fcParams(10_000),
    );
  });
});
