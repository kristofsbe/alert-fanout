// The worker's request to record_attempt for every provider class, checked against core's
// attempt rules: whatever the database coerces, the request itself must point the same way as
// nextAttempt (retry, give up, accept), so the SQL rules and the worker cannot drift apart.
import { describe, expect, test } from "vite-plus/test";
import { nextAttempt, type AttemptState } from "../../core/attempt.ts";
import type { ProviderClass } from "../../core/provider-result.ts";
import { attemptWrite, describeResult } from "./attempt.ts";

const CLASSES: ProviderClass[] = [
  "accepted",
  "definite_reject",
  "mode_mismatch",
  "retryable",
  "ambiguous",
  "key_conflict",
];

describe("attemptWrite", () => {
  test("maps each class to the attempt table's request", () => {
    expect(attemptWrite("accepted", "pm-1")).toEqual({
      toState: "accepted",
      ambiguous: false,
      providerMessageId: "pm-1",
    });
    expect(attemptWrite("definite_reject", null)).toEqual({ toState: "failed", ambiguous: false });
    expect(attemptWrite("retryable", null)).toEqual({ toState: "queued", ambiguous: false });
    expect(attemptWrite("mode_mismatch", null)).toEqual({ toState: "queued", ambiguous: false });
    expect(attemptWrite("ambiguous", null)).toEqual({ toState: "queued", ambiguous: true });
    expect(attemptWrite("key_conflict", null)).toEqual({ toState: "unknown", ambiguous: true });
  });

  test("an acceptance without a providerMessageId is refused", () => {
    expect(() => attemptWrite("accepted", null)).toThrow();
  });

  // With attempts left and no outcome, the request names core's target state; `ambiguous` is set
  // exactly when core marks the delivery uncertain.
  for (const mode of ["keyed", "unkeyed"] as const) {
    for (const cls of CLASSES) {
      test(`${mode} ${cls}: request agrees with core`, () => {
        const sending: AttemptState = {
          status: "sending",
          attemptNo: 1,
          uncertain: false,
          leaseUntilMs: 10,
        };
        const r = nextAttempt(
          sending,
          { type: "provider_result", attemptNo: 1, result: cls },
          { mode, maxAttempts: 5, nowMs: 0, hasOutcome: false },
        );
        if (!r.ok) throw new Error("core rejected a valid provider_result");
        const w = attemptWrite(cls, "pm-1");
        const uncertain =
          r.value.status === "unknown" || ("uncertain" in r.value && r.value.uncertain);
        expect(w.ambiguous).toBe(uncertain);
        // The database coerces an unkeyed ambiguous queued request to unknown (unkeyed_no_resend).
        const requested =
          mode === "unkeyed" && w.toState === "queued" && w.ambiguous ? "unknown" : w.toState;
        expect(requested).toBe(r.value.status);
      });
    }
  }
});

describe("describeResult", () => {
  test("names status and error code, or the network error, and nothing else", () => {
    expect(describeResult({ kind: "network_error", error: "timeout" })).toBe("timeout");
    expect(
      describeResult({
        kind: "response",
        status: 429,
        body: { kind: "error", error: "rate_limited" },
      }),
    ).toBe("429 rate_limited");
    expect(
      describeResult({
        kind: "response",
        status: 202,
        body: { kind: "accepted", replayed: false },
      }),
    ).toBe("202");
  });
});
