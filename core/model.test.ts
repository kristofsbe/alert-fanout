import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { runModel, type Action, type ModelConfig, type ProviderBehaviour } from "./model.ts";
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
