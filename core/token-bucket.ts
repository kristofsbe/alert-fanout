// Token bucket for the provider rate limit. Pure here; the Valkey Lua script must do the same
// integer arithmetic so both give identical answers.
//
// Units: tokens are stored as integer micro-tokens (1 token = 1_000_000). The rate is rounded to
// whole milli-tokens per second, R = max(1, round(ratePerSecond * 1000)). R milli-tokens per
// second is exactly R micro-tokens per millisecond, so a refill over e ms adds e * R micro-tokens
// with no rounding, and refilling in steps gives the same result as one refill.
//
//   C       = burst * 1_000_000                      capacity
//   base    = min(tokens, C)
//   e       = max(0, nowMs - updatedAtMs)
//   refill  = e >= ceilDiv(C - base, R) ? C : base + e * R   (avoids e * R overflowing when e is huge)
//   need    = cost * 1_000_000
//   granted = refill >= need -> tokens' = refill - need, waitMs = 0
//   else      tokens' = refill, waitMs = need > C ? Infinity : ceilDiv(need - refill, R)
//   updatedAtMs' = max(updatedAtMs, nowMs)               (a clock step back never adds tokens)
//
// All values stay below 2^53 (Lua numbers are doubles too) while burst * 1e6 does.

export const MICRO = 1_000_000;

export type BucketConfig = { readonly ratePerSecond: number; readonly burst: number };
export type BucketState = { readonly microTokens: number; readonly updatedAtMs: number };
export type BucketTake = {
  readonly granted: boolean;
  /** 0 when granted; otherwise the ms until `cost` tokens are there (Infinity if cost > burst). */
  readonly waitMs: number;
  readonly state: BucketState;
};

export const fullBucket = (config: BucketConfig, nowMs: number): BucketState => ({
  microTokens: config.burst * MICRO,
  updatedAtMs: nowMs,
});

/** Micro-tokens added per millisecond (= milli-tokens per second). */
export const refillPerMs = (config: BucketConfig): number =>
  Math.max(1, Math.round(config.ratePerSecond * 1000));

/** ceil(a / b) for non-negative integers, exact while a and b are below 2^53. */
function ceilDiv(a: number, b: number): number {
  const q = Math.floor(a / b);
  return q * b < a ? q + 1 : q;
}

export function takeTokens(
  state: BucketState,
  config: BucketConfig,
  nowMs: number,
  cost = 1,
): BucketTake {
  const rate = refillPerMs(config);
  const capacity = config.burst * MICRO;
  const base = Math.min(state.microTokens, capacity);
  const elapsed = Math.max(0, nowMs - state.updatedAtMs);
  const tokens = elapsed >= ceilDiv(capacity - base, rate) ? capacity : base + elapsed * rate;
  const updatedAtMs = Math.max(state.updatedAtMs, nowMs);
  const need = cost * MICRO;

  if (tokens >= need) {
    return { granted: true, waitMs: 0, state: { microTokens: tokens - need, updatedAtMs } };
  }
  const waitMs = need > capacity ? Number.POSITIVE_INFINITY : ceilDiv(need - tokens, rate);
  return { granted: false, waitMs, state: { microTokens: tokens, updatedAtMs } };
}
