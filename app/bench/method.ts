// The benchmark's arithmetic, kept pure so it can be unit-tested: the theoretical minimum set by
// the rate limits, time-to-acceptance quantiles over the eligible deliveries, and duplicate
// acceptances per key. docs/benchmark.md states the same formulas in prose.

/** A token bucket: `burst` tokens at the start, refilled at `ratePerSecond`. */
export type Bucket = { ratePerSecond: number; burst: number };

/**
 * Every bucket a channel's sends pass through: the workers' shared Valkey bucket (the configured
 * quota) and the provider's own quota. An acceptance needs a token from each.
 */
export type ChannelLimits = { buckets: Bucket[] };

/**
 * Upper bound on the acceptances a channel can have `t` seconds after POST /alerts: no bucket
 * hands out more than `burst + rate * t` tokens by then.
 */
export function acceptanceCap(limits: ChannelLimits, t: number): number {
  let cap = Number.POSITIVE_INFINITY;
  for (const b of limits.buckets) cap = Math.min(cap, b.burst + b.ratePerSecond * t);
  return cap;
}

/** Seconds a channel needs, at the least, for `n` acceptances: max over buckets of (n − burst) / rate. */
export function channelMinimumSeconds(limits: ChannelLimits, n: number): number {
  let t = 0;
  for (const b of limits.buckets) t = Math.max(t, Math.max(0, n - b.burst) / b.ratePerSecond);
  return t;
}

/**
 * Theoretical minimum time until a fraction `q` of all eligible deliveries can be accepted:
 * the smallest t with Σ_c min(N_c, cap_c(t)) ≥ ⌈q · Σ_c N_c⌉. For q = 1 this is
 * max_c max_b (N_c − burst_b) / rate_b, i.e. "eligible deliveries on the slowest channel divided
 * by its quota rate", less the initial burst. Ignores every cost but the rate limits (no
 * fan-out, dispatch, network or provider latency), so it is a lower bound for any system.
 */
export function theoreticalMinimumSeconds(
  eligible: Readonly<Record<string, number>>,
  limits: Readonly<Record<string, ChannelLimits>>,
  q = 1,
): number {
  const channels = Object.keys(eligible).filter((c) => (eligible[c] ?? 0) > 0);
  const total = channels.reduce((n, c) => n + (eligible[c] ?? 0), 0);
  const target = Math.ceil(q * total);
  if (target === 0) return 0;
  const limitOf = (c: string): ChannelLimits => {
    const l = limits[c];
    if (!l || l.buckets.length === 0) throw new Error(`no rate limit configured for channel ${c}`);
    return l;
  };
  const reached = (t: number) =>
    channels.reduce((n, c) => n + Math.min(eligible[c] ?? 0, acceptanceCap(limitOf(c), t)), 0);
  let hi = Math.max(...channels.map((c) => channelMinimumSeconds(limitOf(c), eligible[c] ?? 0)));
  if (reached(0) >= target) return 0;
  let lo = 0;
  // Bisection to a microsecond: `reached` is non-decreasing in t.
  while (hi - lo > 1e-6) {
    const mid = (lo + hi) / 2;
    if (reached(mid) >= target) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * Time (ms) by which a fraction `q` of the `eligible` deliveries were accepted: the ⌈q · eligible⌉-th
 * smallest latency. Deliveries never accepted count as infinitely late, so the result is null
 * when fewer than ⌈q · eligible⌉ were accepted.
 */
export function quantileMs(
  latenciesMs: readonly number[],
  eligible: number,
  q: number,
): number | null {
  const k = Math.max(1, Math.ceil(q * eligible));
  if (eligible === 0 || k > latenciesMs.length) return null;
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  return sorted[k - 1] ?? null;
}

/** Acceptances per key, and the keys with more than one (duplicates = Σ (count − 1)). */
export function duplicateAcceptances(keys: readonly string[]): {
  distinct: number;
  duplicates: number;
  duplicatedKeys: string[];
} {
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  const duplicatedKeys = [...counts].filter(([, n]) => n > 1).map(([k]) => k);
  return { distinct: counts.size, duplicates: keys.length - counts.size, duplicatedKeys };
}

/**
 * "sms=350/35,email=250/25" -> { sms: { ratePerSecond: 350, burst: 35 }, ... }. The burst is
 * required: a smaller burst than the real one would make the minimum too high to be a lower bound.
 */
export function parseQuotas(text: string): Record<string, Bucket> {
  const out: Record<string, Bucket> = {};
  for (const part of text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)) {
    const m = /^(\w+)=(\d+(?:\.\d+)?)\/(\d+)$/.exec(part);
    if (!m?.[1] || !m[2] || !m[3]) {
      throw new Error(`quota: bad entry "${part}" (want channel=rate/burst)`);
    }
    const ratePerSecond = Number(m[2]);
    if (!(ratePerSecond > 0)) throw new Error(`quota: rate must be positive in "${part}"`);
    out[m[1]] = { ratePerSecond, burst: Number(m[3]) };
  }
  return out;
}

export const round = (n: number, digits = 3): number => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};
