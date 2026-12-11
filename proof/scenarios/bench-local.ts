// The benchmark on the local stack: every role as a real `node app/<role>/main.ts` process, the
// fake providers with injected latency and light failures, and the benchmark driver
// (`node app/bench/main.ts`) run exactly as on AWS, against URLs. Asserts the method's
// invariants, not a speed: no duplicate acceptance, every database acceptance in a ledger, the
// selection equals the deliveries, and nothing beats the theoretical minimum.
//
// Size and quotas: BENCH_RESIDENTS (default 20000), BENCH_QUOTAS (worker rate/burst per channel,
// default sms=350/35,email=250/25,push=200/20: a minimum of about 45 s at 20k residents),
// BENCH_WORKERS (processes per channel, default 1), BENCH_CONCURRENCY (default 32).
// `vp run bench:local --residents N` sets them (scripts/bench-local.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Channel } from "../../contracts/alerts.ts";
import type { ChaosConfig, ProviderMode } from "../../contracts/fake-provider.ts";
import { parseQuotas } from "../../app/bench/method.ts";
import type { BenchResult } from "../../app/bench/report.ts";
import { hostPort } from "../lib/compose.ts";
import { startNode } from "../lib/process.ts";
import { defineScenario } from "../lib/scenario.ts";
import {
  APP_PASSWORD,
  entry,
  startApi,
  startProvider,
  startRole,
  startStack,
  waitForExit,
  type ProviderProc,
} from "../lib/stack.ts";

const CHANNELS: Channel[] = ["sms", "email", "push"];
const MODES: Record<Channel, ProviderMode> = { sms: "keyed", email: "unkeyed", push: "keyed" };
const RESIDENT_SEED = 20261211;

const intEnv = (name: string, fallback: number) => {
  const v = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(v) || v <= 0) throw new Error(`${name} must be a positive integer`);
  return v;
};

/** Light, realistic provider behaviour: latency, rare 503s and rare accept-then-500s. */
const chaosFor = (ratePerSecond: number, burst: number): Partial<ChaosConfig> => ({
  // The provider's own quota sits 20% above the workers' bucket: the workers' bucket binds.
  ratePerSecond: Math.ceil(ratePerSecond * 1.2),
  burst,
  latencyMs: { min: 20, max: 80 },
  failBeforeAccept: 0.005,
  failAfterAccept: 0.001,
  hangAfterAccept: 0,
  hangMs: 0,
  terminalFailed: 0.05,
  noReceipt: 0.005,
  duplicateReceipt: 0.02,
  reorderReceipts: 0.02,
  receiptDelayMs: { min: 50, max: 500 },
});

export default defineScenario({
  name: "bench-local",
  description:
    "Benchmark driver against the local stack: counts from the database and the provider ledgers agree, no duplicate acceptance, p95 not below the theoretical minimum",
  // The whole local stack runs here: every runtime path, the manifests and the lockfile.
  covers: [
    "app/**",
    "adapters/**",
    "core/**",
    "contracts/**",
    "scripts/bench-local.ts",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "compose.yaml",
    ".node-version",
  ],
  async run(ctx) {
    const residents = intEnv("BENCH_RESIDENTS", 20_000);
    const quotasText = process.env["BENCH_QUOTAS"] ?? "sms=350/35,email=250/25,push=200/20";
    const quotas = parseQuotas(quotasText);
    const workersPerChannel = intEnv("BENCH_WORKERS", 1);
    const concurrency = intEnv("BENCH_CONCURRENCY", 32);
    const timeoutS = intEnv("BENCH_TIMEOUT_S", 900);

    const stack = await startStack(ctx, MODES);
    const api = await startApi(ctx, stack);
    const providers = {} as Record<Channel, ProviderProc>;
    for (const ch of CHANNELS) {
      const q = quotas[ch];
      if (!q) throw new Error(`BENCH_QUOTAS has no ${ch}`);
      providers[ch] = await startProvider(ctx, {
        channel: ch,
        mode: MODES[ch],
        seed: ctx.seed + CHANNELS.indexOf(ch),
        receiptUrl: `${api.base}/receipts/${ch}`,
        chaos: chaosFor(q.ratePerSecond, q.burst),
      });
    }
    const providerEnv = {
      FAKE_SMS_URL: providers.sms.base,
      FAKE_EMAIL_URL: providers.email.base,
      FAKE_PUSH_URL: providers.push.base,
    };
    const env = { ...stack.env, ...providerEnv };
    await ctx.time("startup", async () => {
      await startRole(ctx, "receipts", "receipts", env);
      await startRole(ctx, "reaper", "reaper", env);
      for (const ch of CHANNELS) {
        const q = quotas[ch];
        for (let i = 0; i < workersPerChannel; i++) {
          await startRole(ctx, `worker-${ch}-${i}`, "worker", {
            ...env,
            CHANNEL: ch,
            PROVIDER_MODE: MODES[ch],
            QUOTA_RATE_PER_SECOND: String(q?.ratePerSecond),
            QUOTA_BURST: String(q?.burst),
            WORKER_CONCURRENCY: String(concurrency),
            SEND_TIMEOUT_MS: "2000",
          });
        }
      }
      await startRole(ctx, "dispatcher", "dispatcher", env);
      await startRole(ctx, "fanout", "fanout", { ...env, FANOUT_CHUNK_SIZE: "1000" });
    });

    // The driver, as a separate process, with URLs only (the owner role, to seed residents).
    const ownerUrl = `postgres://af_owner:${APP_PASSWORD}@${stack.env["PGHOST"]}:${stack.env["PGPORT"]}/alert_fanout`;
    const mgmtPort = hostPort(ctx.project, "rabbitmq", 15672);
    const bench = startNode(ctx, "bench", entry("bench"), {
      ...providerEnv,
      BENCH_API_URL: api.base,
      BENCH_DATABASE_URL: ownerUrl,
      BENCH_RABBIT_MGMT_URL: `http://127.0.0.1:${mgmtPort}`,
      RABBITMQ_USERNAME: "af",
      RABBITMQ_PASSWORD: "local-only",
      BENCH_QUOTAS: quotasText,
      BENCH_RESIDENTS: String(residents),
      BENCH_RESIDENT_SEED: String(RESIDENT_SEED),
      BENCH_TIMEOUT_S: String(timeoutS),
      // The fake providers post receipts one at a time, far slower than acceptances: the bench
      // reports terminal receipts with the number still pending instead of waiting for them all.
      BENCH_RECEIPT_WAIT_S: process.env["BENCH_RECEIPT_WAIT_S"] ?? "10",
      FANOUT_CHUNK_SIZE: "1000",
      BENCH_LABEL: `local, ${residents} residents`,
      BENCH_ENVIRONMENT: JSON.stringify({
        where: "desk-1, Docker Compose (PostGIS, RabbitMQ, Valkey) + node processes on one host",
        workersPerChannel,
        workerConcurrency: concurrency,
        fanoutChunkSize: 1000,
        fanoutBatchSize: 250,
      }),
      BENCH_OUT: ctx.outDir,
    });
    await ctx.time("bench", () => waitForExit(bench, (timeoutS + 300) * 1000));
    ctx.assert("the driver exits 0", bench.child.exitCode === 0, { exit: bench.child.exitCode });
    if (bench.child.exitCode !== 0) return;
    const r = JSON.parse(
      readFileSync(join(ctx.outDir, "bench-result.json"), "utf8"),
    ) as BenchResult;

    ctx.assert(
      "the alert selected every resident; deliveries = the independent selection",
      r.counts.residentsSelected === residents &&
        r.counts.deliveriesMatchSelection &&
        r.counts.deliveries === r.counts.eligibleDeliveryKeys,
      r.counts,
    );
    ctx.assert(
      "no delivery is left queued or sending",
      (r.counts.attemptStates["queued"] ?? 0) + (r.counts.attemptStates["sending"] ?? 0) === 0,
      r.counts.attemptStates,
    );
    ctx.assert(
      "0 duplicate provider acceptances in keyed channels (from the ledgers)",
      r.acceptances.distinct > 0 && r.acceptances.duplicatesKeyed === 0,
      { distinct: r.acceptances.distinct, duplicatesKeyed: r.acceptances.duplicatesKeyed },
    );
    ctx.assert(
      "0 duplicate provider acceptances in the unkeyed channel (an uncertain send is never repeated)",
      r.acceptances.duplicatesUnkeyed === 0,
      { duplicatesUnkeyed: r.acceptances.duplicatesUnkeyed, keys: r.acceptances.duplicatedKeys },
    );
    ctx.assert(
      "every database acceptance is in a ledger (key, channel, providerMessageId), and every ledger acceptance is accepted or unknown in the database",
      r.acceptances.dbAccepted > 0 &&
        r.acceptances.dbAcceptedNotInLedger === 0 &&
        r.acceptances.ledgerAcceptedButNotInDb === 0,
      r.acceptances,
    );
    const t = r.timing;
    ctx.assert(
      "p95 and the time to 100% are not below the theoretical minimum (no acceptance before its POST)",
      t.p95Seconds !== null &&
        t.p95Seconds >= t.minimumP95Seconds &&
        (t.p100Seconds === null || t.p100Seconds >= t.minimumAllSeconds) &&
        t.negativeLatencies === 0,
      t,
    );
    ctx.assert(
      "the method's numbers are recorded: quotas, provider latency, queue depth samples, retries, unknown with denominator, query plan",
      Object.keys(r.config.workerQuotas).length === CHANNELS.length &&
        CHANNELS.every((ch) => r.config.providers[ch]?.latencyMs.max === 80) &&
        r.queues.samples > 0 &&
        Object.values(r.queues.maxMessages).some((n) => n > 0) &&
        Number.isInteger(r.attempts.retries) &&
        r.unknown.denominator === r.counts.deliveries &&
        /residents/.test(r.spatialPlan.text) &&
        /Buffers|Execution Time/.test(r.spatialPlan.text),
      { queues: r.queues, retries: r.attempts.retries, unknown: r.unknown },
    );
    ctx.log("bench", {
      residents,
      eligible: r.counts.eligibleDeliveryKeys,
      minimumP95Seconds: t.minimumP95Seconds,
      minimumAllSeconds: t.minimumAllSeconds,
      p50Seconds: t.p50Seconds,
      p95Seconds: t.p95Seconds,
      p99Seconds: t.p99Seconds,
      p100Seconds: t.p100Seconds,
      overheadP95Seconds: t.overheadP95Seconds,
      overheadP95Ratio: t.overheadP95Ratio,
      retries: r.attempts.retries,
      unknown: r.unknown,
      maxQueue: r.queues.maxMessages,
    });
  },
});
