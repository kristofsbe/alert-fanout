import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import {
  runModel,
  type Action,
  type Coverage,
  type ModelConfig,
  type ProviderBehaviour,
} from "./model.ts";
import { fcParams } from "./testing/fc.ts";

// Each run is a random interleaving of worker steps, crashes, clock ticks, reaper passes and
// receipt deliveries; runModel then drains the world and returns every invariant violation.
const NUM_RUNS = 10_000;

const behaviour = fc.constantFrom<ProviderBehaviour>(
  "accept",
  "accept",
  "accept",
  "accept_then_500",
  "accept_then_hang",
  "fail_before_accept",
  "rate_limited",
  "invalid",
  "lb_page",
  "conflict_if_known",
);

const arbAction: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 12,
    arbitrary: fc.record({
      t: fc.constant("worker" as const),
      w: fc.nat(2),
      pick: fc.nat(3),
      behaviour,
      terminal: fc.constantFrom("delivered" as const, "failed" as const, null),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("crash" as const), w: fc.nat(2) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("tick" as const),
      ms: fc.integer({ min: 0, max: 1_500 }),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ t: "reap" as const }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant("receipt" as const), i: fc.nat(7) }) },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("duplicate_receipt" as const), i: fc.nat(7) }),
  },
);

const arbRun = (mode: ModelConfig["mode"], bug?: ModelConfig["bug"]) =>
  fc.record({
    config: fc.record({
      mode: fc.constant(mode),
      deliveries: fc.integer({ min: 1, max: 3 }),
      workers: fc.integer({ min: 1, max: 3 }),
      maxAttempts: fc.integer({ min: 1, max: 4 }),
      leaseMs: fc.constant(1_000),
      ...(bug === undefined ? {} : { bug: fc.constant(bug) }),
    }),
    // size "max": lengths spread over 0..60 instead of fast-check's short default.
    actions: fc.array(arbAction, { maxLength: 60, size: "max" }),
  });

describe("protocol model", () => {
  for (const mode of ["keyed", "unkeyed"] as const) {
    it(`${mode}: every invariant holds under crashes, reaping and late, duplicate or reordered receipts`, () => {
      fc.assert(
        fc.property(arbRun(mode), ({ config, actions }) => {
          expect(runModel(config, actions).violations).toEqual([]);
        }),
        fcParams(NUM_RUNS),
      );
    });
  }

  // The properties must not be vacuous: each deliberately broken variant has to be caught.
  const canaries = [
    {
      mode: "unkeyed",
      bug: "resend_after_ambiguous",
      expected:
        /resent after an uncertain send|provider acceptances for one key|failed for a key|uncertain send ended/,
    },
    { mode: "keyed", bug: "forget_uncertain", expected: /failed for a key the provider accepted/ },
  ] as const;
  for (const { mode, bug, expected } of canaries) {
    it(`canary: ${mode} with bug ${bug} is caught`, () => {
      const property = fc.property(arbRun(mode, bug), ({ config, actions }) => {
        expect(runModel(config, actions).violations).toEqual([]);
      });
      const result = fc.check(property, fcParams(NUM_RUNS));
      expect(result.failed).toBe(true);
      const [counterexample] = result.counterexample ?? [];
      if (counterexample === undefined) throw new Error("no counterexample");
      const { violations } = runModel(counterexample.config, counterexample.actions);
      expect(
        violations.some((v) => expected.test(v)),
        JSON.stringify(violations),
      ).toBe(true);
    });
  }

  // The invariants above only mean something if the generators reach the hard interleavings.
  // A fixed seed keeps this deterministic; each listed state must show up in at least 5 of 2,000
  // runs (keyed late_2xx_on_unknown, a reaped last attempt whose worker then records a 2xx, is the
  // rarest at about 0.35%, so about 35 of the 10,000 property runs).
  const reached: Record<ModelConfig["mode"], readonly Coverage[]> = {
    keyed: [
      "crash_after_send",
      "crash_after_accept",
      "reaped_live_worker",
      "stale_write_rejected",
      "late_2xx_on_unknown",
      "receipt_while_in_flight",
      "unknown_resolved_by_receipt",
      "accepted_by_outcome",
      "key_conflict",
      "failed_rejected",
      "failed_attempts_exhausted",
      "moved_to_unknown",
      "stale_receipt",
      "duplicate_receipt",
    ],
    // Unkeyed: no 409 (the provider accepts a known key again) and no stale write (no requeue
    // after an uncertain send, so no older attempt is still out).
    unkeyed: [
      "crash_after_send",
      "crash_after_accept",
      "reaped_live_worker",
      "late_2xx_on_unknown",
      "receipt_while_in_flight",
      "unknown_resolved_by_receipt",
      "accepted_by_outcome",
      "failed_rejected",
      "failed_attempts_exhausted",
      "moved_to_unknown",
      "stale_receipt",
      "duplicate_receipt",
    ],
  };
  for (const mode of ["keyed", "unkeyed"] as const) {
    it(`${mode}: the generators reach crashes after accept, reaped live workers and early receipts`, () => {
      const runs = fc.sample(arbRun(mode), { numRuns: 2_000, seed: 42 });
      const counts = new Map<Coverage, number>();
      for (const { config, actions } of runs) {
        for (const c of runModel(config, actions).coverage) counts.set(c, (counts.get(c) ?? 0) + 1);
      }
      const rare = reached[mode].filter((c) => (counts.get(c) ?? 0) < 5);
      expect(rare, JSON.stringify(Object.fromEntries(counts))).toEqual([]);
    });
  }

  it("a crash after the provider accepted: keyed retries the key once, unkeyed ends unknown", () => {
    const config = { deliveries: 1, workers: 1, maxAttempts: 3, leaseMs: 1_000 };
    const actions: Action[] = [
      { t: "worker", w: 0, pick: 0, behaviour: "accept", terminal: null }, // take
      { t: "worker", w: 0, pick: 0, behaviour: "accept", terminal: null }, // claim
      { t: "worker", w: 0, pick: 0, behaviour: "accept", terminal: null }, // send: 202
      { t: "crash", w: 0 }, // after_provider_accept
    ];
    const keyed = runModel({ ...config, mode: "keyed" }, actions);
    expect(keyed.violations).toEqual([]);
    expect(keyed.acceptances).toHaveLength(1);
    expect(keyed.deliveries[0]?.attempt).toEqual({ status: "accepted", attemptNo: 2 });

    const unkeyed = runModel({ ...config, mode: "unkeyed" }, actions);
    expect(unkeyed.violations).toEqual([]);
    expect(unkeyed.acceptances).toHaveLength(1);
    expect(unkeyed.deliveries[0]?.attempt).toEqual({ status: "unknown", attemptNo: 1 });
  });
});
