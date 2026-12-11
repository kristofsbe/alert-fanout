// Fail-closed checks for the release proof pack (scripts/proof-pack.ts), kept free of I/O so they
// can be tested. A pack is one proof run of the whole scenario inventory at one clean commit, with
// each scenario's required artifacts and the test and model-check reports.

export type PackSummary = {
  scenario: string;
  ok: boolean;
  runId?: string;
  completed?: boolean;
  sha?: string;
  dirty?: boolean;
  seed: number;
  durationMs: number;
  assertions: { name: string; ok: boolean }[];
};

/** A summary.json found under proof/out/<sha>/, with its folder and the other files in it. */
export type FoundResult = { dir: string; summary: PackSummary; files: string[] };

/** Files a scenario must leave next to its summary.json for the pack to be worth publishing. */
export const REQUIRED_ARTIFACTS: Record<string, (string | RegExp)[]> = {
  "alert-send": ["counts.json", /^ledger-.+\.json$/, "trace.json"],
  "crash-worker": ["counts.json"],
  "crash-dispatcher": ["counts.json"],
  "receipt-chaos": ["counts.json"],
  "fake-provider": ["sink-posts.json", /^ledger-.+\.json$/],
  "ui-send": ["counts.json", "trace.zip", "ui-send.webm"],
  "bench-local": ["bench-result.json"],
  "api-entry": ["api.log"],
};

export const REQUIRED_REPORTS = ["unit.junit.xml", "integration.junit.xml", "quint.txt"];

export type PackInput = {
  sha: string;
  inventory: string[];
  results: FoundResult[];
  /** Report file name -> size in bytes. */
  reports: Record<string, number>;
  /** Pick this run when several runs left output for the commit. */
  runId?: string;
};

export type Pack = { runId: string; results: FoundResult[] };

/** Returns the results to pack, or throws with every reason the pack is refused. */
export function selectPack(input: PackInput): Pack {
  const runIds = [...new Set(input.results.map((r) => r.summary.runId ?? "(none)"))];
  let runId = input.runId;
  if (runId === undefined) {
    const complete = runIds.filter((id) =>
      input.inventory.every((name) =>
        input.results.some((r) => r.summary.runId === id && r.summary.scenario === name),
      ),
    );
    if (complete.length !== 1) {
      throw new Error(
        complete.length === 0
          ? `no single run covers every scenario (${input.inventory.join(", ")}); runs: ${runIds.join(", ") || "none"}`
          : `several complete runs (${complete.join(", ")}); pass --run-id`,
      );
    }
    runId = complete[0] as string;
  }
  const results = input.results
    .filter((r) => r.summary.runId === runId)
    .sort(
      (a, b) =>
        a.summary.scenario.localeCompare(b.summary.scenario) || a.summary.seed - b.summary.seed,
    );

  const problems: string[] = [];
  for (const name of input.inventory) {
    const n = results.filter((r) => r.summary.scenario === name).length;
    if (n !== 1) problems.push(`${name}: ${n} results in run ${runId}, need exactly 1`);
  }
  for (const r of results) {
    const s = r.summary;
    const id = `${s.scenario}/${s.seed}`;
    if (!input.inventory.includes(s.scenario))
      problems.push(`${id}: not in the scenario inventory`);
    if (s.sha !== input.sha) problems.push(`${id}: sha ${String(s.sha)} is not HEAD ${input.sha}`);
    if (s.dirty !== false) problems.push(`${id}: run from a dirty worktree`);
    if (s.completed !== true) problems.push(`${id}: incomplete`);
    if (!s.ok || s.assertions.length === 0 || s.assertions.some((a) => !a.ok))
      problems.push(`${id}: red`);
    for (const want of REQUIRED_ARTIFACTS[s.scenario] ?? []) {
      const found = r.files.some((f) => (typeof want === "string" ? f === want : want.test(f)));
      if (!found) problems.push(`${id}: missing artifact ${String(want)}`);
    }
  }
  const seeds = new Set(results.map((r) => r.summary.seed));
  if (seeds.size > 1) problems.push(`run ${runId} mixes seeds ${[...seeds].join(", ")}`);
  for (const report of REQUIRED_REPORTS) {
    if (!((input.reports[report] ?? 0) > 0)) problems.push(`report ${report} missing or empty`);
  }
  if (problems.length > 0) throw new Error(`no pack:\n- ${problems.join("\n- ")}`);
  return { runId, results };
}
