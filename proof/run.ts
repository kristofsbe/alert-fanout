// Proof runner: `vp run proof <scenario...> [--seed N]`, `--all`, or `--changed <git-ref>`.
// Writes proof/out/<sha>/<scenario>/<seed>/summary.json and exits non-zero if any assertion fails.
import { execFileSync } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, matchesGlob, resolve } from "node:path";
import { parseArgs } from "node:util";
import { seededRng, type Assertion, type Scenario, type ScenarioContext } from "./lib/scenario.ts";

const root = resolve(import.meta.dirname, "..");
const scenarioDir = join(root, "proof", "scenarios");

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

async function loadScenarios(): Promise<Map<string, Scenario>> {
  const out = new Map<string, Scenario>();
  for (const file of readdirSync(scenarioDir)
    .filter((f) => f.endsWith(".ts"))
    .sort()) {
    const mod = (await import(join(scenarioDir, file))) as { default?: Scenario };
    const s = mod.default;
    if (!s) throw new Error(`proof/scenarios/${file}: no default export`);
    if (`${s.name}.ts` !== file)
      throw new Error(`proof/scenarios/${file}: name must be "${file.slice(0, -3)}"`);
    out.set(s.name, s);
  }
  return out;
}

function changedFiles(base: string): string[] {
  const committed = git(["diff", "--name-only", `${base}...HEAD`]);
  const working = git(["diff", "--name-only", "HEAD"]);
  return [...new Set([...committed.split("\n"), ...working.split("\n")].filter(Boolean))];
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
async function runCleanups(): Promise<void> {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch (err) {
      console.error("cleanup failed:", err);
    }
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    console.error(`proof: ${signal}, cleaning up`);
    void runCleanups().finally(() => process.exit(130));
  });
}

async function runOne(s: Scenario, seed: number, sha: string, dirty: boolean): Promise<Summary> {
  const outDir = join(root, "proof", "out", sha, s.name, String(seed));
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
  } finally {
    await runCleanups();
  }
  const summary: Summary = {
    scenario: s.name,
    ok: error === undefined && assertions.length > 0 && assertions.every((a) => a.ok),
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
  writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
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

const scenarios = await loadScenarios();
if (values.list) {
  for (const s of scenarios.values()) console.log(`${s.name}\t${s.description}`);
  process.exit(0);
}

let selected: Scenario[];
if (values.all) selected = [...scenarios.values()];
else if (values.changed !== undefined) {
  const files = changedFiles(values.changed);
  selected = [...scenarios.values()].filter((s) => isTouched(s, files));
  console.log(`proof: ${files.length} changed files, ${selected.length} touched scenarios`);
} else {
  selected = positionals.map((name) => {
    const s = scenarios.get(name);
    if (!s)
      throw new Error(`unknown scenario "${name}"; known: ${[...scenarios.keys()].join(", ")}`);
    return s;
  });
}
if (selected.length === 0 && values.changed === undefined) {
  console.error("usage: vp run proof <scenario...> [--seed N] | --all | --changed <ref> | --list");
  process.exit(2);
}

const seed = values.seed === undefined ? randomInt(0, 2 ** 31) : Number(values.seed);
if (!Number.isInteger(seed) || seed < 0) throw new Error(`--seed must be a non-negative integer`);
if (values.seed === undefined)
  console.log(`proof: random seed ${seed} (replay with --seed ${seed})`);

const sha = git(["rev-parse", "HEAD"]);
const dirty = git(["status", "--porcelain"]).length > 0;
const results: Summary[] = [];
for (const s of selected) results.push(await runOne(s, seed, sha, dirty));
jobSummary(results);

const failed = results.filter((r) => !r.ok);
console.log(
  `proof: ${results.length - failed.length}/${results.length} scenarios green (out: proof/out/${sha}/)`,
);
process.exit(failed.length === 0 ? 0 : 1);
