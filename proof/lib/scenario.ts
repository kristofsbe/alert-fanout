// Scenario contract for the proof runner.

export type Assertion = { name: string; ok: boolean; details?: unknown };

export type ScenarioContext = {
  readonly scenario: string;
  readonly seed: number;
  /** Deterministic PRNG in [0, 1) seeded from `seed`. */
  readonly rng: () => number;
  /** proof/out/<sha>/<scenario>/<seed>/ */
  readonly outDir: string;
  /** Unique per worktree and scenario: use it as the Compose project name and container prefix. */
  readonly project: string;
  assert(name: string, ok: boolean, details?: unknown): void;
  time<T>(name: string, fn: () => Promise<T>): Promise<T>;
  onCleanup(fn: () => Promise<void> | void): void;
  /** Records the digest of a container image the scenario used. */
  recordImage(ref: string): Promise<void>;
  freePort(): Promise<number>;
  /** Writes a file under outDir and returns its path. */
  artifact(name: string, content: string | Uint8Array): string;
  log(message: string, data?: unknown): void;
};

export type Scenario = {
  name: string;
  description: string;
  /** Globs (repo-relative) whose changes make this scenario run on a PR. */
  covers: string[];
  run(ctx: ScenarioContext): Promise<void>;
};

export function defineScenario(s: Scenario): Scenario {
  return s;
}

/** mulberry32: small, fast, good enough for test data. */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
