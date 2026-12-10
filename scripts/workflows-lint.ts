// Workflow gate: actionlint (syntax, expressions, shellcheck-free mode) and zizmor (security).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { toolPath } from "./tools.ts";

const root = resolve(import.meta.dirname, "..");
const workflows = resolve(root, ".github", "workflows");
if (!existsSync(workflows)) {
  console.log("workflows-lint: no .github/workflows yet");
  process.exit(0);
}
execFileSync(await toolPath("actionlint"), ["-shellcheck=", "-pyflakes="], {
  cwd: root,
  stdio: "inherit",
});
execFileSync(
  await toolPath("zizmor"),
  ["--offline", "--no-progress", "--min-severity", "low", resolve(root, ".github")],
  {
    cwd: root,
    stdio: "inherit",
  },
);
console.log("workflows-lint: actionlint and zizmor clean");
