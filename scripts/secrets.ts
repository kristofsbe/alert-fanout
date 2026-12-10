// Secret gate: gitleaks over the full git history plus uncommitted changes.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { toolPath } from "./tools.ts";

const root = resolve(import.meta.dirname, "..");
const gitleaks = await toolPath("gitleaks");
const common = [
  "--redact",
  "--no-banner",
  "--exit-code",
  "1",
  "--config",
  resolve(root, ".gitleaks.toml"),
];

execFileSync(gitleaks, ["git", ...common, root], { stdio: "inherit" });
// Working tree, including untracked files (generated directories are allowlisted by path).
execFileSync(gitleaks, ["dir", ...common, root], { stdio: "inherit" });
console.log("secrets: gitleaks clean (history and working tree)");
