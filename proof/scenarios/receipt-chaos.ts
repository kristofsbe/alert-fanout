// Heavy receipt chaos on one keyed (sms) and one unkeyed (email) channel: duplicated, reordered
// and late receipts, receipts that arrive before the worker records the acceptance (the worker
// waits RECORD_DELAY_MS between the provider's answer and record_attempt), lost and hung responses,
// and a receipt sink that refuses a share of posts (a proxy in front of POST /receipts/:channel,
// so the provider retries). Several rounds, each with a new alert and provider seed derived from
// the run seed, so each run sees other interleavings. After each flush the database matches the
// ledgers exactly.
import { createServer } from "node:http";
import type { Channel } from "../../contracts/alerts.ts";
import type { ChaosConfig, Ledger, ProviderMode } from "../../contracts/fake-provider.ts";
import { defineScenario } from "../lib/scenario.ts";
import {
  assertOracle,
  controlProvider,
  countBy,
  emitted,
  insertGridResidents,
  postAlert,
  readDeliveries,
  readLedger,
  readProgress,
  recount,
  sameJson,
  startApi,
  startProvider,
  startRole,
  startStack,
  until,
  type ProviderProc,
} from "../lib/stack.ts";

const RESIDENTS = 40;
const ROUNDS = 3;
const REFUSE_SHARE = 0.3;
const CHANNELS: Channel[] = ["sms", "email"];
const MODES: Record<Channel, ProviderMode> = { sms: "keyed", email: "unkeyed", push: "keyed" };
const CHAOS: ChaosConfig = {
  ratePerSecond: 10_000,
  burst: 10_000,
  latencyMs: { min: 0, max: 5 },
  failBeforeAccept: 0.05,
  failAfterAccept: 0.08,
  hangAfterAccept: 0.05,
  hangMs: 1_500,
  terminalFailed: 0.3,
  noReceipt: 0.05,
  duplicateReceipt: 0.6,
  reorderReceipts: 0.5,
  receiptDelayMs: { min: 0, max: 300 },
};

export default defineScenario({
  name: "receipt-chaos",
  description:
    "Duplicated, reordered, late and early receipts with a refusing receipt sink, keyed and unkeyed, over several provider seeds: outcomes equal the ledgers",
  covers: [
    "app/receipts/**",
    "app/api/**",
    "app/worker/**",
    "adapters/db/**",
    "adapters/broker/**",
    "core/**",
  ],
  async run(ctx) {
    const stack = await startStack(ctx, MODES);
    await insertGridResidents(stack.owner, RESIDENTS, CHANNELS);
    const api = await startApi(ctx, stack);

    // Receipt sink proxy: refuses REFUSE_SHARE of posts with 503 (seeded), forwards the rest.
    const sink = { refused: 0, forwarded: 0 };
    const proxyPort = await ctx.freePort();
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (ctx.rng() < REFUSE_SHARE) {
          sink.refused += 1;
          res.writeHead(503).end();
          return;
        }
        sink.forwarded += 1;
        fetch(`${api.base}${req.url ?? "/"}`, {
          method: req.method ?? "POST",
          headers: { "content-type": "application/json" },
          body: Buffer.concat(chunks),
        }).then(
          async (r) => res.writeHead(r.status).end(await r.text()),
          () => res.writeHead(502).end(),
        );
      });
    });
    await new Promise<void>((r) => proxy.listen(proxyPort, "127.0.0.1", r));
    ctx.onCleanup(() => new Promise<void>((r) => proxy.close(() => r())));

    const providers = {} as Record<Channel, ProviderProc>;
    for (const [i, ch] of CHANNELS.entries()) {
      providers[ch] = await startProvider(ctx, {
        channel: ch,
        mode: MODES[ch],
        seed: ctx.seed * 1000 + i,
        receiptUrl: `http://127.0.0.1:${proxyPort}/receipts/${ch}`,
        chaos: CHAOS,
      });
    }
    const env: Record<string, string> = {
      ...stack.env,
      FAKE_SMS_URL: providers.sms.base,
      FAKE_EMAIL_URL: providers.email.base,
    };
    await startRole(ctx, "receipts", "receipts", env);
    await startRole(ctx, "dispatcher", "dispatcher", env);
    await startRole(ctx, "fanout", "fanout", { ...env, FANOUT_BATCH_SIZE: "20" });
    await startRole(ctx, "reaper", "reaper", { ...env, REAP_INTERVAL_MS: "500" });
    for (const ch of CHANNELS) {
      await startRole(ctx, `worker-${ch}`, "worker", {
        ...env,
        CHANNEL: ch,
        PROVIDER_MODE: MODES[ch],
        QUOTA_RATE_PER_SECOND: "1000",
        QUOTA_BURST: "50",
        WORKER_CONCURRENCY: "8",
        SEND_TIMEOUT_MS: "600",
        LEASE_MARGIN_MS: "300",
        LEASE_MS: "5000",
        BACKOFF_BASE_MS: "20",
        BACKOFF_CAP_MS: "200",
        RECORD_DELAY_MS: "150",
      });
    }

    const rounds = [];
    for (let round = 0; round < ROUNDS; round++) {
      const seeds = Object.fromEntries(
        CHANNELS.map((ch, i) => [ch, ctx.seed * 1000 + round * 10 + i]),
      ) as Record<Channel, number>;
      for (const ch of CHANNELS) {
        await controlProvider(providers[ch].base, { reset: true, seed: seeds[ch] });
      }
      const label = `round ${round + 1} (provider seeds ${seeds.sms}/${seeds.email})`;
      const refusedBefore = sink.refused;
      const alertId = await postAlert(api.base, CHANNELS);
      const copies = async () => {
        const r = await stack.owner<{ channel: Channel; copies: number }[]>`
          select r.channel::text as channel, sum(1 + r.duplicate_count)::int8 as copies
            from receipts_log r join deliveries d on d.id = r.delivery_id
           where d.alert_id = ${alertId} group by 1`;
        return Object.fromEntries(r.map((x) => [x.channel, Number(x.copies)])) as Partial<
          Record<Channel, number>
        >;
      };
      let ledgers: Ledger[] = [];
      const settled = await until(ctx, `settle-${round + 1}`, 120_000, async () => {
        const p = await readProgress(api.base, alertId);
        if (!p.fanoutDone || p.totals.total !== RESIDENTS * CHANNELS.length) return false;
        if (p.totals.queued + p.totals.sending > 0) return false;
        ledgers = await Promise.all(CHANNELS.map((ch) => readLedger(providers[ch].base)));
        if (ledgers.some((l) => l.pendingReceipts > 0)) return false;
        const c = await copies();
        return ledgers.every((l) => (c[l.channel] ?? 0) >= emitted(l));
      });
      ctx.assert(`${label}: settles, every receipt flushed`, settled);
      const rows = await readDeliveries(stack.owner, alertId);
      const c = await copies();
      ctx.assert(
        `${label}: receipts_log holds exactly the copies each provider emitted (refused posts retried, none lost or extra)`,
        ledgers.every((l) => c[l.channel] === emitted(l)),
        { copies: c, emitted: ledgers.map((l) => [l.channel, emitted(l)]) },
      );
      assertOracle(ctx, label, rows, ledgers, true);

      const log = await stack.owner<{ result: string; n: number; dups: number }[]>`
        select r.result::text as result, count(*)::int8 as n, sum(r.duplicate_count)::int8 as dups
          from receipts_log r join deliveries d on d.id = r.delivery_id
         where d.alert_id = ${alertId} group by 1 order by 1`;
      const results = Object.fromEntries(log.map((x) => [x.result, Number(x.n)]));
      const duplicates = log.reduce((n, x) => n + Number(x.dups), 0);
      const [early] = await stack.owner<{ n: number }[]>`
        select count(distinct d.id)::int8 as n
          from deliveries d join receipts_log r on r.delivery_id = d.id
         where d.alert_id = ${alertId} and d.attempt_state = 'accepted'
           and r.received_at < d.attempt_updated_at`;
      const [coerced] = await stack.owner<{ n: number }[]>`
        select count(*)::int8 as n from attempt_log l join deliveries d on d.id = l.delivery_id
         where d.alert_id = ${alertId} and l.reason = 'outcome_exists'`;
      const receiptsFirst = Number(early?.n ?? 0);
      const outcomeExists = Number(coerced?.n ?? 0);
      ctx.assert(
        `${label}: the chaos happened: duplicate and stale receipts, receipts before the worker recorded the acceptance, refused posts`,
        duplicates > 0 &&
          (results["stale"] ?? 0) > 0 &&
          receiptsFirst > 0 &&
          sink.refused > refusedBefore,
        { duplicates, results, receiptsFirst, refused: sink.refused - refusedBefore },
      );
      const progress = await readProgress(api.base, alertId);
      ctx.assert(
        `${label}: progress counters equal a recount of the rows`,
        sameJson(progress.totals, recount(rows)),
        { progress: progress.totals, recount: recount(rows) },
      );
      const unknown = rows.filter((r) => r.attempt_state === "unknown");
      const byKey = new Map(
        ledgers.flatMap((l) => l.acceptances).map((a) => [a.idempotencyKey, a]),
      );
      ctx.assert(
        `${label}: every unknown delivery is an acceptance without any receipt`,
        unknown.every(
          (r) => r.attempt_uncertain && byKey.get(r.delivery_key)?.terminalStatus === null,
        ),
        { unknown: unknown.length },
      );
      rounds.push({
        round: round + 1,
        providerSeeds: seeds,
        deliveries: rows.length,
        unknown: { count: unknown.length, of: rows.length },
        perChannel: Object.fromEntries(
          CHANNELS.map((ch) => {
            const l = ledgers.find((x) => x.channel === ch);
            return [
              ch,
              {
                mode: MODES[ch],
                states: countBy(
                  rows.filter((r) => r.channel === ch),
                  (r) => r.attempt_state,
                ),
                outcomes: countBy(
                  rows.filter((r) => r.channel === ch),
                  (r) => r.outcome_state ?? "none",
                ),
                ledgerAttempts: countBy(l?.attempts ?? [], (a) => a.result),
                acceptances: l?.acceptances.length,
                receiptsEmitted: l ? emitted(l) : 0,
              },
            ];
          }),
        ),
        receiptsLog: { results, duplicates },
        receiptsBeforeRecord: receiptsFirst,
        outcomeExistsCoercions: outcomeExists,
        sinkRefused: sink.refused - refusedBefore,
      });
    }
    const summary = { seed: ctx.seed, rounds, sink };
    ctx.artifact("counts.json", JSON.stringify(summary, null, 2));
    ctx.log("counts", summary);
  },
});
