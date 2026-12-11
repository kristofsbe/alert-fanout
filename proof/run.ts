// Proof runner: `vp run proof <scenario...> [--seed N]`, `--all`, or `--changed <git-ref>`.
// Writes proof/out/<sha>/<scenario>/<seed>/summary.json and exits non-zero if any assertion fails.
// Fails closed: a scenario that cannot be imported, calls process.exit, throws, leaves a cleanup
// error, or does not produce a fresh, completed summary is a failure.
import { execFileSync } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, matchesGlob, resolve } from "node:path";
import { parseArgs } from "node:util";
import { seededRng, type Assertion, type Scenario, type ScenarioContext } from "./lib/scenario.ts";

const root = resolve(import.meta.dirname, "..");
const realExit = process.exit.bind(process);
const scenarioDir = join(root, "proof", "scenarios");

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function inventory(): string[] {
  return readdirSync(scenarioDir)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => f.slice(0, -3))
    .sort();
}

async function importScenario(name: string): Promise<Scenario> {
  const mod = (await import(join(scenarioDir, `${name}.ts`))) as { default?: Scenario };
  const s = mod.default;
  if (!s) throw new Error(`proof/scenarios/${name}.ts: no default export`);
  if (s.name !== name) throw new Error(`proof/scenarios/${name}.ts: name must be "${name}"`);
  return s;
}

/** Both sides of every rename (--no-renames lists a rename as delete + add), plus local changes. */
function changedFiles(base: string): string[] {
  const lists = [
    git(["diff", "--name-only", "--no-renames", `${base}...HEAD`]),
    git(["diff", "--name-only", "--no-renames", "HEAD"]),
    git(["ls-files", "--others", "--exclude-standard"]),
  ];
  return [...new Set(lists.flatMap((l) => l.split("\n")).filter(Boolean))];
}

/** Scenarios present at the base and missing now. */
function deletedScenarios(base: string, current: string[]): string[] {
  const before = git(["ls-tree", "--name-only", `${base}`, "proof/scenarios/"])
    .split("\n")
    .filter((f) => f.endsWith(".ts"))
    .map((f) => f.slice("proof/scenarios/".length, -3));
  return before.filter((n) => !current.includes(n));
}

function isTouched(s: Scenario, files: string[]): boolean {
  const globs = [...s.covers, `proof/scenarios/${s.name}.ts`, "proof/lib/**", "proof/run.ts"];
  return files.some((f) => globs.some((g) => matchesGlob(f, g)));
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() =>
        typeof addr === "object" && addr ? res(addr.port) : rej(new Error("no port")),
      );
    });
  });
}

type Summary = {
  scenario: string;
  ok: boolean;
  /** Unique per runner invocation: a summary from an earlier run never counts. */
  runId: string;
  completed: boolean;
  sha: string;
  dirty: boolean;
  seed: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  node: string;
  images: { ref: string; digest: string }[];
  assertions: Assertion[];
  timings: Record<string, number>;
  error?: string;
};

const cleanups: (() => Promise<void> | void)[] = [];
/** Runs every cleanup step (last registered first) and returns the errors; never stops early. */
async function runCleanups(): Promise<string[]> {
  const errors: string[] = [];
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  cleanup failed: ${msg}`);
      errors.push(msg);
    }
  }
  return errors;
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    console.error(`proof: ${signal}, cleaning up`);
    void runCleanups().finally(() => realExit(130));
  });
}

function outDirFor(sha: string, name: string, seed: number): string {
  return join(root, "proof", "out", sha, name, String(seed));
}

function writeSummary(outDir: string, summary: Summary): void {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

type RunInfo = { seed: number; sha: string; dirty: boolean; runId: string };

function failedSummary(name: string, info: RunInfo, error: string): Summary {
  const now = new Date().toISOString();
  return {
    scenario: name,
    ok: false,
    runId: info.runId,
    completed: true,
    sha: info.sha,
    dirty: info.dirty,
    seed: info.seed,
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    node: process.version,
    images: [],
    assertions: [],
    timings: {},
    error,
  };
}

async function runOne(s: Scenario, info: RunInfo): Promise<Summary> {
  const { seed, sha, dirty, runId } = info;
  const outDir = outDirFor(sha, s.name, seed);
  mkdirSync(outDir, { recursive: true });
  const worktree = createHash("sha256").update(root).digest("hex").slice(0, 8);
  const assertions: Assertion[] = [];
  const timings: Record<string, number> = {};
  const images: { ref: string; digest: string }[] = [];
  const started = Date.now();
  const ctx: ScenarioContext = {
    scenario: s.name,
    seed,
    rng: seededRng(seed),
    outDir,
    project: `af-${worktree}-${s.name}`.toLowerCase().replace(/[^a-z0-9-]/g, "-"),
    assert(name, ok, details) {
      assertions.push(details === undefined ? { name, ok } : { name, ok, details });
      console.log(`  ${ok ? "pass" : "FAIL"}  ${name}`);
    },
    async time(name, fn) {
      const t0 = performance.now();
      try {
        return await fn();
      } finally {
        timings[name] = Math.round(performance.now() - t0);
      }
    },
    onCleanup(fn) {
      cleanups.push(fn);
    },
    recordImage(ref) {
      const pinned = /@(sha256:[0-9a-f]{64})$/.exec(ref)?.[1];
      if (pinned) {
        images.push({ ref, digest: pinned });
        return Promise.resolve();
      }
      const digest = execFileSync(
        "docker",
        ["image", "inspect", "--format", "{{json .RepoDigests}}", ref],
        { encoding: "utf8" },
      );
      const list = JSON.parse(digest) as string[];
      images.push({ ref, digest: list[0] ?? "local-build" });
      return Promise.resolve();
    },
    freePort,
    artifact(name, content) {
      const path = join(outDir, name);
      writeFileSync(path, content);
      return path;
    },
    log(message, data) {
      console.log(`  ${message}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);
    },
  };

  let error: string | undefined;
  console.log(`proof ${s.name} seed=${seed}`);
  try {
    await s.run(ctx);
  } catch (err) {
    error = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`  ERROR ${error}`);
  }
  const cleanupErrors = await runCleanups();
  if (cleanupErrors.length > 0) {
    error = [error, ...cleanupErrors.map((e) => `cleanup: ${e}`)].filter(Boolean).join("\n");
  }
  const summary: Summary = {
    scenario: s.name,
    ok: error === undefined && assertions.length > 0 && assertions.every((a) => a.ok),
    runId,
    completed: true,
    sha,
    dirty,
    seed,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    node: process.version,
    images,
    assertions,
    timings,
    ...(error === undefined ? {} : { error }),
  };
  writeSummary(outDir, summary);
  return summary;
}

function jobSummary(results: Summary[]): void {
  const file = process.env["GITHUB_STEP_SUMMARY"];
  if (!file) return;
  const lines = ["| scenario | seed | result | assertions | ms |", "|---|---|---|---|---|"];
  for (const r of results) {
    const passed = r.assertions.filter((a) => a.ok).length;
    lines.push(
      `| ${r.scenario} | ${r.seed} | ${r.ok ? "pass" : "FAIL"} | ${passed}/${r.assertions.length} | ${r.durationMs} |`,
    );
  }
  appendFileSync(file, `### Proof\n\n${lines.join("\n")}\n\n`);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    seed: { type: "string" },
    all: { type: "boolean", default: false },
    changed: { type: "string" },
    list: { type: "boolean", default: false },
  },
});

const seed = values.seed === undefined ? randomInt(0, 2 ** 31) : Number(values.seed);
if (!Number.isInteger(seed) || seed < 0) throw new Error(`--seed must be a non-negative integer`);
const info: RunInfo = {
  seed,
  sha: git(["rev-parse", "HEAD"]),
  dirty: git(["status", "--porcelain"]).length > 0,
  runId: randomUUID(),
};

// A scenario must never end the runner itself.
process.exit = ((code?: number | string | null) => {
  throw new Error(`process.exit(${String(code)}) called inside a scenario`);
}) as typeof process.exit;

const results: Summary[] = [];
const names = inventory();
const scenarios = new Map<string, Scenario>();
for (const name of names) {
  try {
    scenarios.set(name, await importScenario(name));
  } catch (err) {
    const msg = `import failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
    console.error(`proof ${name}: ${msg}`);
    const summary = failedSummary(name, info, msg);
    rmSync(outDirFor(info.sha, name, seed), { recursive: true, force: true });
    writeSummary(outDirFor(info.sha, name, seed), summary);
    results.push(summary);
  }
}

if (values.list) {
  for (const s of scenarios.values()) console.log(`${s.name}\t${s.description}`);
  realExit(results.length === 0 ? 0 : 1);
}

let selected: Scenario[];
if (values.all) selected = [...scenarios.values()];
else if (values.changed !== undefined) {
  const files = changedFiles(values.changed);
  selected = [...scenarios.values()].filter((s) => isTouched(s, files));
  console.log(`proof: ${files.length} changed files, ${selected.length} touched scenarios`);
  const removed = deletedScenarios(values.changed, names);
  if (removed.length > 0 && process.env["PROOF_ALLOW_SCENARIO_REMOVAL"] !== "1") {
    for (const name of removed) {
      results.push(failedSummary(name, info, "scenario deleted; needs the gate-change label"));
      console.error(`proof ${name}: deleted since ${values.changed} (gate-change label required)`);
    }
  }
} else {
  selected = positionals
    .map((name) => {
      const s = scenarios.get(name);
      if (!s && !names.includes(name))
        throw new Error(`unknown scenario "${name}"; known: ${names.join(", ")}`);
      return s;
    })
    .filter((s): s is Scenario => s !== undefined);
}
if (selected.length === 0 && results.length === 0 && values.changed === undefined) {
  console.error("usage: vp run proof <scenario...> [--seed N] | --all | --changed <ref> | --list");
  realExit(2);
}
if (values.seed === undefined)
  console.log(`proof: random seed ${seed} (replay with --seed ${seed})`);

let current: string | undefined;
process.on("exit", () => {
  if (current !== undefined) process.exitCode = 1;
});
for (const s of selected) {
  current = s.name;
  // Remove an earlier result for this SHA and seed; other scenarios' results stay.
  rmSync(outDirFor(info.sha, s.name, seed), { recursive: true, force: true });
  results.push(await runOne(s, info));
  current = undefined;
}

// Every selected scenario must have left a fresh, completed summary from this run.
for (const s of selected) {
  const file = join(outDirFor(info.sha, s.name, seed), "summary.json");
  const fresh = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as Partial<Summary>)
    : undefined;
  if (fresh?.runId !== info.runId || fresh.completed !== true) {
    results.push(failedSummary(s.name, info, "no fresh, completed summary.json from this run"));
  }
}
jobSummary(results);

const failed = results.filter((r) => !r.ok);
console.log(
  `proof: ${results.length - failed.length}/${results.length} results green (out: proof/out/${info.sha}/)`,
);
realExit(failed.length === 0 ? 0 : 1);
