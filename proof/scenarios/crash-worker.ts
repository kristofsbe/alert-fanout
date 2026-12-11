// A channel worker SIGKILLs itself right after the provider's 2xx and before record_attempt
// (FAILPOINT=after_provider_accept), once per channel: sms keyed, email unkeyed with receipts held
// back, push unkeyed with a provider that never sends receipts. A fresh worker and the reaper
// take over. No other chaos, so every number is exact and pinned against the providers' ledgers.
import type { Channel } from "../../contracts/alerts.ts";
import type { Ledger, ProviderMode } from "../../contracts/fake-provider.ts";
import { defineScenario } from "../lib/scenario.ts";
import {
  CALM,
  assertOracle,
  controlProvider,
  countBy,
  emitted,
  insertGridResidents,
  listUnreachable,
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
  type DeliveryRow,
  type ProviderProc,
} from "../lib/stack.ts";

const RESIDENTS = 30;
const CHANNELS: Channel[] = ["sms", "email", "push"];
const MODES: Record<Channel, ProviderMode> = { sms: "keyed", email: "unkeyed", push: "unkeyed" };
/** FAILPOINT_AT per channel: the N-th acceptance kills the worker (1..RESIDENTS, from the seed). */
const MULT: Record<Channel, number> = { sms: 7, email: 11, push: 13 };
const LEASE_MS = 4_000;

export default defineScenario({
  name: "crash-worker",
  description:
    "Worker killed after the provider's 2xx, before recording it: keyed retries with the same key (1 acceptance), unkeyed stays unknown until a receipt (or forever without one)",
  covers: [
    "app/worker/**",
    "app/reaper/**",
    "app/receipts/**",
    "app/runtime.ts",
    "adapters/db/**",
    "adapters/provider/**",
    "core/**",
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
        chaos: ch === "push" ? { ...CALM, noReceipt: 1 } : CALM,
      });
    }
    // Hold receipts back: sms until the keyed retry is pinned (a receipt before the reap would
    // settle the attempt without a retry), email until its unknown state is pinned.
    await controlProvider(providers.sms.base, { receiptsPaused: true });
    await controlProvider(providers.email.base, { receiptsPaused: true });

    const env: Record<string, string> = {
      ...stack.env,
      FAKE_SMS_URL: providers.sms.base,
      FAKE_EMAIL_URL: providers.email.base,
      FAKE_PUSH_URL: providers.push.base,
    };
    const workerEnv = (ch: Channel, extra: Record<string, string>) => ({
      ...env,
      CHANNEL: ch,
      PROVIDER_MODE: MODES[ch],
      QUOTA_RATE_PER_SECOND: "1000",
      QUOTA_BURST: "50",
      SEND_TIMEOUT_MS: "1000",
      LEASE_MARGIN_MS: "500",
      LEASE_MS: String(LEASE_MS),
      ...extra,
    });
    await startRole(ctx, "receipts", "receipts", env);
    await startRole(ctx, "dispatcher", "dispatcher", env);
    await startRole(ctx, "fanout", "fanout", {
      ...env,
      FANOUT_CHUNK_SIZE: "200",
      FANOUT_BATCH_SIZE: "10",
    });
    const failAt = Object.fromEntries(
      CHANNELS.map((ch) => [ch, 1 + ((ctx.seed * MULT[ch]) % RESIDENTS)]),
    ) as Record<Channel, number>;
    const crashing = await Promise.all(
      CHANNELS.map((ch) =>
        startRole(
          ctx,
          `worker-${ch}-crash`,
          "worker",
          workerEnv(ch, {
            // One delivery in flight, so the N-th acceptance is the only unrecorded one.
            WORKER_PREFETCH: "1",
            WORKER_CONCURRENCY: "1",
            FAILPOINT: "after_provider_accept",
            FAILPOINT_AT: String(failAt[ch]),
          }),
        ),
      ),
    );

    const alertId = await postAlert(api.base, CHANNELS);
    const signals = await ctx.time("crash", () =>
      Promise.all(crashing.map((p) => waitForExit(p, 60_000))),
    );
    ctx.assert(
      "each crashing worker died by SIGKILL at its failpoint",
      signals.every((s) => s === "SIGKILL"),
      { signals, failAt },
    );

    // Pin 1: right after the crash (no reaper yet).
    const afterCrash = await readDeliveries(stack.owner, alertId);
    const ledgersAtCrash = await readLedgers(providers);
    const killed = {} as Record<Channel, DeliveryRow>;
    for (const ch of CHANNELS) {
      const rows = afterCrash.filter((r) => r.channel === ch);
      const l = ledgersAtCrash[ch];
      const n = failAt[ch];
      const sending = rows.filter((r) => r.attempt_state === "sending");
      ctx.assert(
        `${ch} after the crash: ${n - 1} accepted, 1 sending, ${RESIDENTS - n} queued; ledger ${n} attempts, ${n} acceptances`,
        sameJson(
          countBy(rows, (r) => r.attempt_state),
          compact({
            accepted: n - 1,
            queued: RESIDENTS - n,
            sending: 1,
          }),
        ) &&
          l.attempts.length === n &&
          l.acceptances.length === n &&
          sending.length === 1 &&
          l.acceptances.at(-1)?.idempotencyKey === sending[0]?.delivery_key,
        {
          states: countBy(rows, (r) => r.attempt_state),
          attempts: l.attempts.length,
          acceptances: l.acceptances.length,
        },
      );
      if (sending[0]) killed[ch] = sending[0];
    }
    if (CHANNELS.some((ch) => killed[ch] === undefined)) return;

    // A fresh worker per channel (no failpoint) and the reaper take over.
    await startRole(ctx, "reaper", "reaper", { ...env, REAP_INTERVAL_MS: "500" });
    for (const ch of CHANNELS) {
      await startRole(ctx, `worker-${ch}`, "worker", workerEnv(ch, { WORKER_CONCURRENCY: "4" }));
    }
    const settled = await until(ctx, "settle", 60_000, async () => {
      const p = await readProgress(api.base, alertId);
      return (
        p.fanoutDone && p.totals.total === RESIDENTS * 3 && p.totals.queued + p.totals.sending === 0
      );
    });
    ctx.assert("every delivery settles after the restart", settled);

    // Pin 2: settled, sms and email receipts still held.
    const held = await readDeliveries(stack.owner, alertId);
    const ledgersHeld = await readLedgers(providers);
    const byKey = new Map(held.map((r) => [r.delivery_key, r]));
    const attemptsOf = (l: Ledger, key: string) =>
      l.attempts.filter((a) => a.idempotencyKey === key).map((a) => a.result);
    const accOf = (l: Ledger, key: string) => l.acceptances.filter((a) => a.idempotencyKey === key);

    const sms = ledgersHeld.sms;
    const smsKilled = byKey.get(killed.sms.delivery_key);
    const smsAcc = accOf(sms, killed.sms.delivery_key);
    ctx.assert(
      "keyed: the killed delivery has exactly 2 ledger attempts (accepted, then replayed) and 1 acceptance",
      sameJson(attemptsOf(sms, killed.sms.delivery_key), ["accepted", "replayed"]) &&
        smsAcc.length === 1,
      { attempts: attemptsOf(sms, killed.sms.delivery_key), acceptances: smsAcc.length },
    );
    ctx.assert(
      "keyed: the killed delivery ends accepted (attempt 2, uncertain) with the first acceptance's providerMessageId",
      smsKilled?.attempt_state === "accepted" &&
        smsKilled.attempt_no === 2 &&
        smsKilled.attempt_uncertain &&
        smsKilled.provider_message_id === smsAcc[0]?.providerMessageId,
      smsKilled,
    );
    ctx.assert(
      `keyed: ${RESIDENTS + 1} ledger attempts, ${RESIDENTS} acceptances, every other key exactly 1 attempt and 1 acceptance`,
      sms.attempts.length === RESIDENTS + 1 &&
        sms.acceptances.length === RESIDENTS &&
        held
          .filter((r) => r.channel === "sms" && r.id !== killed.sms.id)
          .every(
            (r) =>
              sameJson(attemptsOf(sms, r.delivery_key), ["accepted"]) &&
              accOf(sms, r.delivery_key).length === 1 &&
              r.attempt_state === "accepted" &&
              !r.attempt_uncertain,
          ),
      { attempts: sms.attempts.length, acceptances: sms.acceptances.length },
    );
    for (const ch of ["email", "push"] as const) {
      const l = ledgersHeld[ch];
      const row = byKey.get(killed[ch].delivery_key);
      ctx.assert(
        `unkeyed ${ch}: before receipts, the killed delivery is unknown (uncertain) with exactly 1 ledger attempt and 1 acceptance`,
        row?.attempt_state === "unknown" &&
          row.attempt_uncertain &&
          sameJson(attemptsOf(l, killed[ch].delivery_key), ["accepted"]) &&
          accOf(l, killed[ch].delivery_key).length === 1,
        { row, attempts: attemptsOf(l, killed[ch].delivery_key) },
      );
      ctx.assert(
        `unkeyed ${ch}: ${RESIDENTS} ledger attempts and acceptances; ${RESIDENTS - 1} accepted, 1 unknown`,
        l.attempts.length === RESIDENTS &&
          l.acceptances.length === RESIDENTS &&
          sameJson(
            countBy(
              held.filter((r) => r.channel === ch),
              (r) => r.attempt_state,
            ),
            { accepted: RESIDENTS - 1, unknown: 1 },
          ),
        { attempts: l.attempts.length, acceptances: l.acceptances.length },
      );
    }
    assertOracle(
      ctx,
      "before the receipt flush",
      held,
      CHANNELS.map((ch) => ledgersHeld[ch]),
      false,
    );

    // Release the held receipts and wait for the flush.
    await controlProvider(providers.sms.base, { receiptsPaused: false });
    await controlProvider(providers.email.base, { receiptsPaused: false });
    const flushed = await until(ctx, "receipt-flush", 60_000, async () => {
      const ls = await readLedgers(providers);
      if (CHANNELS.some((ch) => ls[ch].pendingReceipts > 0)) return false;
      const copies = await receiptCopies(stack.owner);
      return CHANNELS.every((ch) => (copies[ch] ?? 0) >= emitted(ls[ch]));
    });
    ctx.assert("every receipt reaches receipts_log after the release", flushed);

    const final = await readDeliveries(stack.owner, alertId);
    const ledgers = await readLedgers(providers);
    const fByKey = new Map(final.map((r) => [r.delivery_key, r]));
    const emailRow = fByKey.get(killed.email.delivery_key);
    const emailAcc = accOf(ledgers.email, killed.email.delivery_key)[0];
    ctx.assert(
      "unkeyed with receipts: after the flush the killed delivery is accepted via its receipt (same providerMessageId, outcome = terminalStatus)",
      emailRow?.attempt_state === "accepted" &&
        emailRow.attempt_no === 1 &&
        emailAcc !== undefined &&
        emailRow.provider_message_id === emailAcc.providerMessageId &&
        emailRow.outcome_state === emailAcc.terminalStatus,
      { row: emailRow, terminalStatus: emailAcc?.terminalStatus },
    );
    const pushRow = fByKey.get(killed.push.delivery_key);
    ctx.assert(
      "unkeyed without receipts: after the flush the killed delivery is still unknown, no outcome",
      pushRow?.attempt_state === "unknown" &&
        pushRow.outcome_state === null &&
        ledgers.push.acceptances.every((a) => a.terminalStatus === null),
      pushRow,
    );
    const unreachable = await listUnreachable(api.base, alertId);
    const unknownListed = unreachable.filter((u) => u.attemptState === "unknown");
    const failedReceipts = final.filter((r) => r.outcome_state === "failed").map((r) => r.id);
    ctx.assert(
      "GET /alerts/:id/unreachable lists that one push delivery as unknown, plus exactly the deliveries with a failed receipt",
      unknownListed.length === 1 &&
        unknownListed[0]?.deliveryId === killed.push.id &&
        unknownListed[0].channel === "push" &&
        failedReceipts.length > 0 &&
        sameJson(
          unreachable
            .filter((u) => u.deliveryId !== killed.push.id)
            .map((u) => u.deliveryId)
            .sort((a, b) => a - b),
          failedReceipts.sort((a, b) => a - b),
        ) &&
        unreachable.every((u) => u.attemptState === "unknown" || u.outcomeState === "failed"),
      { unknown: unknownListed, listed: unreachable.length, failedReceipts: failedReceipts.length },
    );
    assertOracle(
      ctx,
      "after the receipt flush",
      final,
      CHANNELS.map((ch) => ledgers[ch]),
      true,
    );
    const progress = await readProgress(api.base, alertId);
    ctx.assert(
      "progress counters equal a recount of the rows",
      sameJson(progress.totals, recount(final)),
      {
        progress: progress.totals,
      },
    );

    const unknown = final.filter((r) => r.attempt_state === "unknown").length;
    const summary = {
      seed: ctx.seed,
      residents: RESIDENTS,
      deliveries: final.length,
      failAt,
      unknown: { count: unknown, of: final.length },
      perChannel: Object.fromEntries(
        CHANNELS.map((ch) => [
          ch,
          {
            mode: MODES[ch],
            killedDeliveryId: killed[ch].id,
            afterCrash: countBy(
              afterCrash.filter((r) => r.channel === ch),
              (r) => r.attempt_state,
            ),
            final: countBy(
              final.filter((r) => r.channel === ch),
              (r) => r.attempt_state,
            ),
            ledgerAttempts: countBy(ledgers[ch].attempts, (a) => a.result),
            ledgerAcceptances: ledgers[ch].acceptances.length,
            killedAttempts: attemptsOf(ledgers[ch], killed[ch].delivery_key),
            killedFinal: fByKey.get(killed[ch].delivery_key)?.attempt_state,
          },
        ]),
      ),
    };
    ctx.artifact("counts.json", JSON.stringify(summary, null, 2));
    ctx.log("counts", summary);
  },
});

async function readLedgers(p: Record<Channel, ProviderProc>): Promise<Record<Channel, Ledger>> {
  const entries = await Promise.all(
    Object.entries(p).map(async ([ch, v]) => [ch, await readLedger(v.base)] as const),
  );
  return Object.fromEntries(entries) as Record<Channel, Ledger>;
}

/** Drops zero counts (countBy never reports them). */
function compact(o: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v > 0));
}
