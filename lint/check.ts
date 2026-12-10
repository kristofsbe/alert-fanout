// Structure gate (Layer 1): ast-grep rule tests, a scan of the source tree, and canaries.
// A canary is a known-bad file placed at its real path in a scratch copy of the repo layout;
// each rule must fire on it, so a rule (including its `files` globs) can never pass vacuously.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const sg = join(root, "node_modules", ".bin", "ast-grep");
const SOURCE_DIRS = ["core", "adapters", "app", "proof", "scripts", "contracts"];

function ruleIds(): string[] {
  return readdirSync(join(root, "lint", "rules"))
    .filter((f) => f.endsWith(".yml"))
    .map((f) => {
      const id = /^id:\s*(\S+)/m.exec(readFileSync(join(root, "lint", "rules", f), "utf8"))?.[1];
      if (!id) throw new Error(`lint/rules/${f}: no id`);
      return id;
    });
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

// 1. Rule tests (valid and invalid snippets).
execFileSync(sg, ["test", "--skip-snapshot-tests"], { cwd: root, stdio: "inherit" });

// 2. The source tree must be clean.
const dirs = SOURCE_DIRS.filter((d) => existsSync(join(root, d)));
execFileSync(sg, ["scan", "--error", ...dirs], { cwd: root, stdio: "inherit" });

// 3. Canaries.
const failures: string[] = [];
for (const id of ruleIds()) {
  const canaryDir = join(root, "lint", "canaries", id);
  if (!existsSync(canaryDir)) {
    failures.push(`${id}: no canary in lint/canaries/${id}/`);
    continue;
  }
  const scratch = mkdtempSync(join(tmpdir(), "af-canary-"));
  try {
    cpSync(join(root, "sgconfig.yml"), join(scratch, "sgconfig.yml"));
    cpSync(join(root, "lint", "rules"), join(scratch, "lint", "rules"), { recursive: true });
    cpSync(canaryDir, scratch, { recursive: true });
    const res = spawnSync(sg, ["scan", "--json=compact", "--filter", `^${id}$`], {
      cwd: scratch,
      encoding: "utf8",
    });
    const hits = JSON.parse(res.stdout || "[]") as { file: string; ruleId: string }[];
    for (const file of filesUnder(canaryDir)) {
      const rel = relative(canaryDir, file);
      if (!hits.some((h) => h.ruleId === id && h.file === rel)) {
        failures.push(`${id}: canary ${rel} did not fail the rule`);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(
  `lint: ${ruleIds().length} rules, rule tests pass, source clean, every canary fails its rule`,
);
