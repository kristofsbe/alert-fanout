import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import {
  acceptanceCap,
  channelMinimumSeconds,
  duplicateAcceptances,
  parseQuotas,
  quantileMs,
  theoreticalMinimumSeconds,
  type ChannelLimits,
} from "./method.ts";

const one = (ratePerSecond: number, burst: number): ChannelLimits => ({
  buckets: [{ ratePerSecond, burst }],
});

describe("theoretical minimum", () => {
  it("is (N − burst) / rate for one channel and one bucket", () => {
    expect(channelMinimumSeconds(one(100, 10), 1010)).toBe(10);
    expect(theoreticalMinimumSeconds({ sms: 1010 }, { sms: one(100, 10) })).toBeCloseTo(10, 5);
  });

  it("takes the slowest channel and the tightest bucket", () => {
    const limits = {
      sms: {
        buckets: [
          { ratePerSecond: 100, burst: 0 },
          { ratePerSecond: 50, burst: 0 },
        ],
      },
      email: one(1000, 0),
    };
    // sms: 1000 / 50 = 20 s (the provider bucket binds); email: 1000 / 1000 = 1 s.
    expect(theoreticalMinimumSeconds({ sms: 1000, email: 1000 }, limits)).toBeCloseTo(20, 5);
  });

  it("is 0 when the bursts cover the target, and with no deliveries", () => {
    expect(theoreticalMinimumSeconds({ sms: 5 }, { sms: one(1, 10) })).toBe(0);
    expect(theoreticalMinimumSeconds({ sms: 0 }, {})).toBe(0);
  });

  it("refuses a channel with deliveries and no rate limit", () => {
    expect(() => theoreticalMinimumSeconds({ sms: 5 }, {})).toThrow(/no rate limit/);
  });

  it("q = 0.95: the earliest time the caps can reach ⌈0.95 N⌉ acceptances (property)", () => {
    const channel = fc.record({
      n: fc.integer({ min: 0, max: 50_000 }),
      rate: fc.integer({ min: 1, max: 5_000 }),
      burst: fc.integer({ min: 1, max: 500 }),
      providerRate: fc.integer({ min: 1, max: 5_000 }),
      providerBurst: fc.integer({ min: 1, max: 500 }),
    });
    fc.assert(
      fc.property(
        fc.array(channel, { minLength: 1, maxLength: 3 }),
        fc.double({ min: 0.01, max: 1, noNaN: true }),
        (cs, q) => {
          const eligible: Record<string, number> = {};
          const limits: Record<string, ChannelLimits> = {};
          cs.forEach((c, i) => {
            eligible[`c${i}`] = c.n;
            limits[`c${i}`] = {
              buckets: [
                { ratePerSecond: c.rate, burst: c.burst },
                { ratePerSecond: c.providerRate, burst: c.providerBurst },
              ],
            };
          });
          const total = cs.reduce((n, c) => n + c.n, 0);
          const target = Math.ceil(q * total);
          const reached = (t: number) =>
            Object.keys(eligible).reduce(
              (n, c) =>
                n + Math.min(eligible[c] ?? 0, acceptanceCap(limits[c] ?? { buckets: [] }, t)),
              0,
            );
          const t = theoreticalMinimumSeconds(eligible, limits, q);
          expect(reached(t)).toBeGreaterThanOrEqual(target - 1e-6);
          if (t > 1e-3) expect(reached(t - 1e-3)).toBeLessThan(target);
          // Never above the q = 1 minimum.
          expect(t).toBeLessThanOrEqual(theoreticalMinimumSeconds(eligible, limits, 1) + 1e-6);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("quantiles over the eligible deliveries", () => {
  it("is the ⌈q · eligible⌉-th smallest latency", () => {
    expect(quantileMs([30, 10, 20, 40], 4, 0.5)).toBe(20);
    expect(quantileMs([30, 10, 20, 40], 4, 0.95)).toBe(40);
    expect(quantileMs([5], 1, 0.01)).toBe(5);
  });

  it("counts deliveries never accepted as infinitely late", () => {
    // 3 of 4 accepted: p50 exists, p95 and p100 do not.
    expect(quantileMs([10, 20, 30], 4, 0.5)).toBe(20);
    expect(quantileMs([10, 20, 30], 4, 0.95)).toBeNull();
    expect(quantileMs([], 0, 0.5)).toBeNull();
  });
});

describe("duplicate acceptances", () => {
  it("counts acceptances beyond the first per key", () => {
    expect(duplicateAcceptances(["a", "b", "a", "a"])).toEqual({
      distinct: 2,
      duplicates: 2,
      duplicatedKeys: ["a"],
    });
    expect(duplicateAcceptances([]).duplicates).toBe(0);
  });
});

describe("parseQuotas", () => {
  it("reads channel=rate/burst", () => {
    expect(parseQuotas("sms=350/35, email=2.5/1")).toEqual({
      sms: { ratePerSecond: 350, burst: 35 },
      email: { ratePerSecond: 2.5, burst: 1 },
    });
  });

  it("requires the burst and a positive rate", () => {
    expect(() => parseQuotas("sms=350")).toThrow(/rate\/burst/);
    expect(() => parseQuotas("sms=0/1")).toThrow(/positive/);
  });
});
