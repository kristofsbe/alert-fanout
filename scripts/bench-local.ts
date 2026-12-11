// `vp run bench:local [--residents N] [--quotas sms=R/B,...] [--workers N] [--concurrency N]
// [--seed N]`: the bench-local proof scenario at a chosen size. The scenario reads its size from
// BENCH_* variables; this sets them and runs `node proof/run.ts bench-local --seed N`.
// Output: proof/out/<sha>/bench-local/<seed>/bench-result.{json,md}.
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    residents: { type: "string" },
    quotas: { type: "string" },
    workers: { type: "string" },
    concurrency: { type: "string" },
    "timeout-s": { type: "string" },
    seed: { type: "string", default: "1" },
  },
});
const env: Record<string, string> = {};
const set = (name: string, v: string | undefined) => {
  if (v !== undefined) env[name] = v;
};
set("BENCH_RESIDENTS", values.residents);
set("BENCH_QUOTAS", values.quotas);
set("BENCH_WORKERS", values.workers);
set("BENCH_CONCURRENCY", values.concurrency);
set("BENCH_TIMEOUT_S", values["timeout-s"]);
console.log(`bench:local ${JSON.stringify(env)} seed ${values.seed}`);
const r = spawnSync(
  process.execPath,
  [join(root, "proof/run.ts"), "bench-local", "--seed", values.seed],
  { cwd: root, env: { ...process.env, ...env }, stdio: "inherit" },
);
process.exit(r.status ?? 1);
