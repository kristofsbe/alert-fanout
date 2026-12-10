// Exponential backoff with full jitter: a uniform whole number of ms in [0, min(cap, base * 2^(n-1))].

export type BackoffConfig = { readonly baseMs: number; readonly capMs: number };

/** The upper bound of the delay before retry `attemptNo` (1-based). */
export function backoffCeilingMs(attemptNo: number, config: BackoffConfig): number {
  const exp = Math.max(0, attemptNo - 1);
  // 2 ** exp is Infinity for large exp; min() then picks the cap.
  return Math.floor(Math.min(config.capMs, config.baseMs * 2 ** exp));
}

/** `rng` returns a number in [0, 1), like Math.random; values outside are clamped. */
export function backoffMs(attemptNo: number, config: BackoffConfig, rng: () => number): number {
  const ceiling = backoffCeilingMs(attemptNo, config);
  const u = Math.min(Math.max(rng(), 0), 1 - Number.EPSILON);
  return Math.floor(u * (ceiling + 1));
}
