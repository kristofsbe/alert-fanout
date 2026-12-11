// Quint gate: simulate the delivery spec in both modes with a fixed seed, and require the
// known-wrong variant (blind resend in unkeyed mode) to violate the claim, so the check is not vacuous.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { ensureEvaluator } from "./evaluator.ts";

const root = resolve(import.meta.dirname, "..");
await ensureEvaluator(root);
const quint = resolve(root, "node_modules", ".bin", "quint");
const spec = resolve(import.meta.dirname, "delivery.qnt");
const samples = process.env["QUINT_SAMPLES"] ?? "20000";
const seed = process.env["QUINT_SEED"] ?? "1";

function run(main: string, invariant: string): { ok: boolean; out: string } {
  const args = [
    "run",
    spec,
    `--main=${main}`,
    `--invariant=${invariant}`,
    "--max-steps=25",
    `--max-samples=${samples}`,
    `--seed=${seed}`,
  ];
  const res = spawnSync(quint, args, { cwd: root, encoding: "utf8" });
  return { ok: res.status === 0, out: `${res.stdout}${res.stderr}` };
}

const failures: string[] = [];
for (const main of ["keyed", "unkeyed"]) {
  const r = run(main, "safety");
  console.log(
    `quint ${main} safety: ${r.ok ? "holds" : "VIOLATED"} (${samples} samples, seed ${seed})`,
  );
  if (!r.ok) failures.push(`${main}: safety violated\n${r.out}`);
}
const canary = run("unkeyedBlindRetry", "atMostOneAcceptance");
console.log(
  `quint unkeyedBlindRetry atMostOneAcceptance: ${canary.ok ? "NOT FOUND" : "violated, as it must be"}`,
);
if (canary.ok) failures.push("canary: the blind-retry variant did not violate atMostOneAcceptance");

if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
