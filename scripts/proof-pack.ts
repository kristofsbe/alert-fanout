// Builds the proof-pack zip attached to each GitHub release: every scenario's summary.json and
// artifacts for the current commit, plus the test and model-check reports in proof/out/<sha>/reports/.
// Fails closed: no summaries, or any red summary, means no pack.
// Usage: node scripts/proof-pack.ts [--out dist] [--label v0.1.0]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

type Summary = {
  scenario: string;
  ok: boolean;
  seed: number;
  completed?: boolean;
  durationMs: number;
  assertions: { name: string; ok: boolean }[];
};

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: { out: { type: "string", default: "dist" }, label: { type: "string" } },
});
const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const label = values.label ?? sha.slice(0, 12);
const shaDir = join(root, "proof", "out", sha);
if (!existsSync(shaDir))
  throw new Error(`no proof output for ${sha}; run \`vp run proof --all\` first`);

const summaries: Summary[] = readdirSync(shaDir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && e.name === "summary.json")
  .map((e) => JSON.parse(readFileSync(join(e.parentPath, e.name), "utf8")) as Summary)
  .sort((a, b) => a.scenario.localeCompare(b.scenario) || a.seed - b.seed);
if (summaries.length === 0) throw new Error("no summary.json found");
const red = summaries.filter((s) => !s.ok || s.completed !== true);
if (red.length > 0) {
  throw new Error(
    `red or incomplete scenarios, no pack: ${red.map((s) => `${s.scenario}/${s.seed}`).join(", ")}`,
  );
}

const rows = summaries.map((s) => {
  const passed = s.assertions.filter((a) => a.ok).length;
  return `| ${s.scenario} | ${s.seed} | ${passed}/${s.assertions.length} | ${s.durationMs} |`;
});
const reports = existsSync(join(shaDir, "reports"))
  ? readdirSync(join(shaDir, "reports")).sort()
  : [];
const index = [
  `# Proof pack ${label}`,
  "",
  `Commit \`${sha}\`. Every scenario below is green; each folder holds its \`summary.json\` (seed, image digests, assertions, timings) and artifacts.`,
  "",
  "| scenario | seed | assertions | ms |",
  "|---|---|---|---|",
  ...rows,
  "",
  reports.length > 0
    ? `Reports: ${reports.map((r) => `\`reports/${r}\``).join(", ")}.`
    : "No reports.",
  "",
].join("\n");
writeFileSync(join(shaDir, "INDEX.md"), index);

const outDir = resolve(root, values.out);
mkdirSync(outDir, { recursive: true });
const zipPath = join(outDir, "proof-pack.zip");
rmSync(zipPath, { force: true });
execFileSync("zip", ["-q", "-r", "-X", zipPath, "."], { cwd: shaDir, stdio: "inherit" });
writeFileSync(join(outDir, "proof-pack.md"), index);
console.log(`proof-pack: ${summaries.length} green results -> ${relative(root, zipPath)}`);
