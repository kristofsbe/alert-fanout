import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { backoffCeilingMs, backoffMs } from "./backoff.ts";
import { fcParams } from "./testing/fc.ts";

const config = { baseMs: 100, capMs: 10_000 };

describe("backoffMs", () => {
  it("doubles the ceiling per attempt up to the cap", () => {
    expect([1, 2, 3, 7, 8, 1_000_000].map((n) => backoffCeilingMs(n, config))).toEqual([
      100, 200, 400, 6_400, 10_000, 10_000,
    ]);
  });

  it("spans the whole range [0, ceiling]", () => {
    expect(backoffMs(3, config, () => 0)).toBe(0);
    expect(backoffMs(3, config, () => 0.999_999_999)).toBe(400);
    expect(backoffMs(3, config, () => 1)).toBe(400);
  });

  it("is a whole number in [0, ceiling], and the ceiling never decreases", () => {
    const arbConfig = fc
      .tuple(fc.integer({ min: 1, max: 10_000 }), fc.integer({ min: 1, max: 1_000_000 }))
      .map(([baseMs, capMs]) => ({ baseMs, capMs }));
    fc.assert(
      fc.property(
        arbConfig,
        fc.integer({ min: 1, max: 2_000 }),
        fc.double({ min: -1, max: 2, noNaN: true }),
        (cfg, n, u) => {
          const ms = backoffMs(n, cfg, () => u);
          const ceiling = backoffCeilingMs(n, cfg);
          return (
            Number.isSafeInteger(ms) &&
            ms >= 0 &&
            ms <= ceiling &&
            ceiling <= cfg.capMs &&
            backoffCeilingMs(n + 1, cfg) >= ceiling
          );
        },
      ),
      fcParams(10_000),
    );
  });
});
