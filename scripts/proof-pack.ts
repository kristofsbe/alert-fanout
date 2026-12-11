// Builds the proof-pack zip attached to each GitHub release: every scenario's summary.json and
// artifacts for the current commit, plus the test and model-check reports in proof/out/<sha>/reports/.
// Fails closed (scripts/proof-pack-check.ts): one run must cover the whole scenario inventory at
// this clean commit, all green, with each scenario's required artifacts and every report.
// Usage: node scripts/proof-pack.ts [--out dist] [--label v0.1.0] [--run-id <uuid>]
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type FoundResult, type PackSummary, selectPack } from "./proof-pack-check.ts";

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    out: { type: "string", default: "dist" },
    label: { type: "string" },
    "run-id": { type: "string" },
  },
});
const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const label = values.label ?? sha.slice(0, 12);
const shaDir = join(root, "proof", "out", sha);
if (!existsSync(shaDir))
  throw new Error(`no proof output for ${sha}; run \`vp run proof --all\` first`);

const inventory = readdirSync(join(root, "proof", "scenarios"))
  .filter((f) => f.endsWith(".ts"))
  .map((f) => f.slice(0, -3));
const found: FoundResult[] = readdirSync(shaDir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && e.name === "summary.json")
  .map((e) => ({
    dir: e.parentPath,
    summary: JSON.parse(readFileSync(join(e.parentPath, e.name), "utf8")) as PackSummary,
    files: readdirSync(e.parentPath),
  }));
const reportsDir = join(shaDir, "reports");
const reportSizes: Record<string, number> = existsSync(reportsDir)
  ? Object.fromEntries(readdirSync(reportsDir).map((f) => [f, statSync(join(reportsDir, f)).size]))
  : {};
const pack = selectPack({
  sha,
  inventory,
  results: found,
  reports: reportSizes,
  ...(values["run-id"] === undefined ? {} : { runId: values["run-id"] }),
});
const summaries = pack.results.map((r) => r.summary);

const rows = summaries.map((s) => {
  const passed = s.assertions.filter((a) => a.ok).length;
  return `| ${s.scenario} | ${s.seed} | ${passed}/${s.assertions.length} | ${s.durationMs} |`;
});
const reports = Object.keys(reportSizes).sort();
const index = [
  `# Proof pack ${label}`,
  "",
  `Commit \`${sha}\`, proof run \`${pack.runId}\`. Every scenario in the inventory is green; each folder holds its \`summary.json\` (seed, image digests, assertions, timings) and artifacts.`,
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
// Only this run's folders, the reports and the index: output of other runs stays out.
const entries = ["INDEX.md", "reports", ...pack.results.map((r) => relative(shaDir, r.dir))];
execFileSync("zip", ["-q", "-r", "-X", zipPath, ...entries], { cwd: shaDir, stdio: "inherit" });
writeFileSync(join(outDir, "proof-pack.md"), index);
console.log(
  `proof-pack: run ${pack.runId}, ${summaries.length} green results -> ${relative(root, zipPath)}`,
);
