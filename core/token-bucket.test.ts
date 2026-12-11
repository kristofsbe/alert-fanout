import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import {
  MICRO,
  fullBucket,
  refillPerMs,
  takeTokens,
  type BucketConfig,
  type BucketState,
} from "./token-bucket.ts";
import { fcParams } from "./testing/fc.ts";

describe("takeTokens", () => {
  it("drains the burst, then refills at the rate", () => {
    const config = { ratePerSecond: 2, burst: 2 };
    let state = fullBucket(config, 0);
    expect(takeTokens(state, config, 0).granted).toBe(true);
    state = takeTokens(state, config, 0).state;
    state = takeTokens(state, config, 0).state;
    expect(takeTokens(state, config, 0)).toMatchObject({ granted: false, waitMs: 500 });
    expect(takeTokens(state, config, 500).granted).toBe(true);
  });

  it("handles a fractional rate without losing the remainder", () => {
    const config = { ratePerSecond: 0.3, burst: 1 };
    let state: BucketState = { microTokens: 0, updatedAtMs: 0 };
    for (let t = 1; t < 3334; t++) state = takeTokens(state, config, t, 0).state;
    expect(takeTokens(state, config, 3333).granted).toBe(false);
    expect(takeTokens(state, config, 3334).granted).toBe(true);
  });

  it("never grants a cost above the burst", () => {
    const config = { ratePerSecond: 5, burst: 3 };
    expect(takeTokens(fullBucket(config, 0), config, 10_000, 4)).toMatchObject({
      granted: false,
      waitMs: Number.POSITIVE_INFINITY,
    });
  });

  it("rounds the rate to whole milli-tokens per second, never below one", () => {
    const rate = (ratePerSecond: number) => refillPerMs({ ratePerSecond, burst: 1 });
    // 1.005 * 1000 is 1004.999… in doubles: rounding, not truncation, gives 1005.
    expect([1.005, 0.0015, 0.0005, 0.0004, 0, -1].map(rate)).toEqual([1005, 2, 1, 1, 1, 1]);
  });

  it("caps stored tokens at the burst, e.g. after the burst was lowered", () => {
    const config = { ratePerSecond: 1, burst: 2 };
    const overfull = { microTokens: 10 * MICRO, updatedAtMs: 0 };
    expect(takeTokens(overfull, config, 0, 0).state.microTokens).toBe(2 * MICRO);
    expect(takeTokens(overfull, config, 0, 3)).toMatchObject({ granted: false });
  });

  it("stays exact at the largest burst and elapsed time", () => {
    const config = { ratePerSecond: 1_000_000, burst: 9_000_000_000 };
    const empty = { microTokens: 0, updatedAtMs: 0 };
    const full = takeTokens(empty, config, Number.MAX_SAFE_INTEGER, 0).state;
    expect(full.microTokens).toBe(config.burst * MICRO);
    const wait = takeTokens(empty, config, 0, config.burst);
    expect(wait.waitMs).toBe((config.burst * MICRO) / refillPerMs(config));
    expect(Number.isSafeInteger(wait.waitMs)).toBe(true);
  });

  it("does not add tokens when the clock steps back", () => {
    const config = { ratePerSecond: 1, burst: 1 };
    const empty = { microTokens: 0, updatedAtMs: 5_000 };
    expect(takeTokens(empty, config, 1_000).state).toEqual(empty);
  });
});

const arbConfig: fc.Arbitrary<BucketConfig> = fc.record({
  ratePerSecond: fc.integer({ min: 1, max: 1_000_000 }).map((m) => m / 1000),
  burst: fc.integer({ min: 1, max: 1_000 }),
});
const arbSetup = arbConfig.chain((config) =>
  fc.record({
    config: fc.constant(config),
    state: fc.record({
      microTokens: fc.integer({ min: 0, max: config.burst * MICRO }),
      updatedAtMs: fc.integer({ min: 0, max: 2_000_000_000_000 }),
    }),
    calls: fc.array(
      fc.record({
        dtMs: fc.integer({ min: 0, max: 5_000 }),
        cost: fc.integer({ min: 0, max: config.burst + 1 }),
      }),
      { maxLength: 30 },
    ),
  }),
);

describe("takeTokens: properties", () => {
  it("grants at most the starting tokens plus rate x elapsed time, and stays within [0, burst]", () => {
    fc.assert(
      fc.property(arbSetup, ({ config, state: start, calls }) => {
        let state = start;
        let now = start.updatedAtMs;
        let granted = 0;
        for (const { dtMs, cost } of calls) {
          now += dtMs;
          const r = takeTokens(state, config, now, cost);
          if (r.granted) granted += cost * MICRO;
          state = r.state;
          const t = state.microTokens;
          if (!Number.isSafeInteger(t) || t < 0 || t > config.burst * MICRO) return false;
        }
        return granted <= start.microTokens + (now - start.updatedAtMs) * refillPerMs(config);
      }),
      fcParams(10_000),
    );
  });

  it("waitMs is exact: granted after waitMs, not one ms before", () => {
    fc.assert(
      fc.property(arbSetup, fc.integer({ min: 1, max: 1_000 }), ({ config, state }, cost) => {
        fc.pre(cost <= config.burst);
        const now = state.updatedAtMs;
        const r = takeTokens(state, config, now, cost);
        if (r.granted) return r.waitMs === 0;
        const later = takeTokens(r.state, config, now + r.waitMs, cost).granted;
        const earlier = takeTokens(r.state, config, now + r.waitMs - 1, cost).granted;
        return r.waitMs >= 1 && later && !earlier;
      }),
      fcParams(10_000),
    );
  });

  it("refilling in two steps equals refilling once", () => {
    fc.assert(
      fc.property(
        arbSetup,
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 3 }),
        ({ config, state }, a, b, cost) => {
          const t0 = state.updatedAtMs;
          const stepped = takeTokens(
            takeTokens(state, config, t0 + a, 0).state,
            config,
            t0 + a + b,
            cost,
          );
          expect(stepped).toEqual(takeTokens(state, config, t0 + a + b, cost));
        },
      ),
      fcParams(10_000),
    );
  });
});
