// The dispatcher SIGKILLs itself after the broker confirmed a batch and before
// mark_batch_published (FAILPOINT=after_broker_confirm). After the restart that batch is
// published a second time; the per-delivery claim makes the duplicate message harmless in both
// modes. Workers start only after the queues are counted, so the duplicate is visible there.
import { Connection } from "rabbitmq-client";
import { DELIVERY_QUEUES } from "../../adapters/broker/topology.ts";
import type { Channel } from "../../contracts/alerts.ts";
import type { Ledger, ProviderMode } from "../../contracts/fake-provider.ts";
import { defineScenario } from "../lib/scenario.ts";
import {
  CALM,
  assertOracle,
  countBy,
  emitted,
  insertGridResidents,
  logLines,
  postAlert,
  readDeliveries,
  readLedger,
  readProgress,
  receiptCopies,
  recount,
  sameJson,
  startApi,
  startProvider,
  startRole,
  startStack,
  until,
  waitForExit,
  type ProviderProc,
} from "../lib/stack.ts";

const RESIDENTS = 60;
const BATCH_SIZE = 10;
const CHANNELS: Channel[] = ["sms", "email"];
const MODES: Record<Channel, ProviderMode> = { sms: "keyed", email: "unkeyed", push: "keyed" };
const BATCHES = (RESIDENTS / BATCH_SIZE) * CHANNELS.length;

type BatchRow = { id: number; channel: Channel; published: boolean; lease_owner: string | null };

export default defineScenario({
  name: "crash-dispatcher",
  description:
    "Dispatcher killed between the broker confirm and mark_batch_published: the batch is published twice, every delivery is still sent once",
  covers: [
    "app/dispatcher/**",
    "app/worker/**",
    "app/runtime.ts",
    "adapters/broker/**",
    "adapters/db/**",
  ],
  async run(ctx) {
    const stack = await startStack(ctx, MODES);
    await insertGridResidents(stack.owner, RESIDENTS, CHANNELS);
    const api = await startApi(ctx, stack);
    const providers = {} as Record<Channel, ProviderProc>;
    for (const [i, ch] of CHANNELS.entries()) {
      providers[ch] = await startProvider(ctx, {
        channel: ch,
        mode: MODES[ch],
        seed: ctx.seed * 10 + i,
        receiptUrl: `${api.base}/receipts/${ch}`,
        chaos: CALM,
      });
    }
    const env: Record<string, string> = {
      ...stack.env,
      FAKE_SMS_URL: providers.sms.base,
      FAKE_EMAIL_URL: providers.email.base,
    };
    const amqp = new Connection({ url: stack.amqpUrl, retryLow: 200, retryHigh: 1000 });
    ctx.onCleanup(() => amqp.close());
    const depth = async () => {
      const out = {} as Record<Channel, number>;
      for (const ch of CHANNELS) {
        const ok = await amqp.queueDeclare({ queue: DELIVERY_QUEUES[ch], passive: true });
        out[ch] = ok.messageCount;
      }
      return out;
    };
    const batches = async () =>
      (
        await stack.owner<BatchRow[]>`
          select id::int8 as id, channel::text as channel, published_at is not null as published,
                 lease_owner
            from batches order by id`
      ).map((b) => ({ ...b, id: Number(b.id) }));

    await startRole(ctx, "receipts", "receipts", env);
    await startRole(ctx, "fanout", "fanout", {
      ...env,
      FANOUT_CHUNK_SIZE: "500",
      FANOUT_BATCH_SIZE: String(BATCH_SIZE),
    });
    const alertId = await postAlert(api.base, CHANNELS);
    const fannedOut = await until(ctx, "fanout", 30_000, async () => {
      const p = await readProgress(api.base, alertId);
      return p.fanoutDone && p.totals.total === RESIDENTS * CHANNELS.length;
    });
    const before = await batches();
    ctx.assert(
      `fan-out wrote ${BATCHES} batches of ${BATCH_SIZE} before the dispatcher starts`,
      fannedOut && before.length === BATCHES && before.every((b) => !b.published),
      { batches: before.length },
    );

    // The dispatcher claims all batches in one call and publishes them in id order: the N-th
    // confirm kills it.
    const failAt = 1 + ((ctx.seed * 5) % BATCHES);
    const dispatcherEnv = { ...env, DISPATCH_LEASE_MS: "3000", DISPATCH_LIMIT: "50" };
    const crashing = await startRole(
      ctx,
      "dispatcher-crash",
      "dispatcher",
      { ...dispatcherEnv, FAILPOINT: "after_broker_confirm", FAILPOINT_AT: String(failAt) },
      false,
    );
    const signal = await waitForExit(crashing, 30_000);
    ctx.assert("the dispatcher died by SIGKILL at its failpoint", signal === "SIGKILL", {
      signal,
      failAt,
    });
    const killedBatch = before[failAt - 1];
    if (!killedBatch) return;
    const afterCrash = await batches();
    const confirmed = before.slice(0, failAt);
    const expectDepth = (rows: BatchRow[], extra?: Channel) =>
      Object.fromEntries(
        CHANNELS.map((ch) => [
          ch,
          rows.filter((b) => b.channel === ch).length + (extra === ch ? 1 : 0),
        ]),
      );
    const depthAfterCrash = await depth();
    ctx.assert(
      `after the crash: ${failAt - 1} batches marked published; batch ${failAt} confirmed by the broker but not marked; ${failAt} messages in the queues`,
      afterCrash.filter((b) => b.published).length === failAt - 1 &&
        afterCrash.slice(0, failAt - 1).every((b) => b.published) &&
        afterCrash[failAt - 1]?.published === false &&
        afterCrash[failAt - 1]?.lease_owner !== null &&
        sameJson(depthAfterCrash, expectDepth(confirmed)),
      { depth: depthAfterCrash, killedBatch: killedBatch.id },
    );

    await startRole(ctx, "dispatcher", "dispatcher", dispatcherEnv);
    const republished = await until(ctx, "republish", 30_000, async () =>
      (await batches()).every((b) => b.published),
    );
    const depthAfterRestart = await depth();
    ctx.assert(
      `after the restart every batch row is published; the queues hold ${BATCHES + 1} messages (batch ${killedBatch.id} twice)`,
      republished && sameJson(depthAfterRestart, expectDepth(before, killedBatch.channel)),
      { depth: depthAfterRestart },
    );

    // Now the workers and the reaper.
    await startRole(ctx, "reaper", "reaper", { ...env, REAP_INTERVAL_MS: "500" });
    const workers = [];
    for (const ch of CHANNELS) {
      workers.push(
        await startRole(ctx, `worker-${ch}`, "worker", {
          ...env,
          CHANNEL: ch,
          PROVIDER_MODE: MODES[ch],
          QUOTA_RATE_PER_SECOND: "1000",
          QUOTA_BURST: "50",
          SEND_TIMEOUT_MS: "1000",
          LEASE_MS: "10000",
        }),
      );
    }
    const settled = await until(ctx, "settle", 60_000, async () => {
      const p = await readProgress(api.base, alertId);
      if (p.totals.queued + p.totals.sending > 0) return false;
      const ls = await Promise.all(CHANNELS.map((ch) => readLedger(providers[ch].base)));
      if (ls.some((l) => l.pendingReceipts > 0)) return false;
      const copies = await receiptCopies(stack.owner);
      if (!ls.every((l) => (copies[l.channel] ?? 0) >= emitted(l))) return false;
      const d = await depth();
      return CHANNELS.every((ch) => d[ch] === 0);
    });
    ctx.assert("every delivery settles and both queues drain", settled);

    const rows = await readDeliveries(stack.owner, alertId);
    const ledgers = await Promise.all(CHANNELS.map((ch) => readLedger(providers[ch].base)));
    const attemptsPerKey = countBy(
      ledgers.flatMap((l: Ledger) => l.attempts),
      (a) => a.idempotencyKey ?? "",
    );
    ctx.assert(
      `every one of the ${rows.length} deliveries has exactly 1 ledger attempt and 1 acceptance and is accepted`,
      rows.length === RESIDENTS * CHANNELS.length &&
        rows.every((r) => attemptsPerKey[r.delivery_key] === 1 && r.attempt_state === "accepted") &&
        ledgers.every((l) => l.acceptances.length === RESIDENTS && l.attempts.length === RESIDENTS),
      {
        attempts: ledgers.map((l) => l.attempts.length),
        states: countBy(rows, (r) => r.attempt_state),
      },
    );
    const handled = workers.flatMap((w) =>
      logLines(w).filter(
        (l) => l["msg"] === "batch done" || l["msg"] === "batch has nothing to claim",
      ),
    );
    const perBatch = countBy(handled, (l) => String(l["batchId"]));
    const sentPerBatch = countBy(rows, (r) => String(r.batch_id));
    ctx.assert(
      `the workers handled batch ${killedBatch.id} twice and every other batch once; the duplicate sent nothing`,
      perBatch[String(killedBatch.id)] === 2 &&
        before.every((b) => b.id === killedBatch.id || perBatch[String(b.id)] === 1) &&
        Object.values(sentPerBatch).every((n) => n === BATCH_SIZE),
      { perBatch, killedBatch: killedBatch.id },
    );
    assertOracle(ctx, "after the flush", rows, ledgers, true);
    const progress = await readProgress(api.base, alertId);
    ctx.assert(
      "progress counters equal a recount of the rows",
      sameJson(progress.totals, recount(rows)),
      progress.totals,
    );

    const summary = {
      seed: ctx.seed,
      deliveries: rows.length,
      batches: BATCHES,
      failAt,
      killedBatch: { id: killedBatch.id, channel: killedBatch.channel },
      queueDepth: { afterCrash: depthAfterCrash, afterRestart: depthAfterRestart },
      workerBatchHandling: perBatch,
      ledger: Object.fromEntries(
        ledgers.map((l) => [
          l.channel,
          { mode: l.mode, attempts: l.attempts.length, acceptances: l.acceptances.length },
        ]),
      ),
    };
    ctx.artifact("counts.json", JSON.stringify(summary, null, 2));
    ctx.log("counts", summary);
  },
});
