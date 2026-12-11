// Shared fast-check parameters for core/ property tests. FC_SEED=<int> replays a reported seed.
import type { Parameters } from "fast-check";

export function fcParams<T>(numRuns: number): Parameters<T> {
  const raw = process.env["FC_SEED"];
  if (raw === undefined || raw === "") return { numRuns };
  const seed = Number(raw);
  if (!Number.isSafeInteger(seed)) throw new Error(`FC_SEED must be an integer, got ${raw}`);
  return { numRuns, seed };
}
