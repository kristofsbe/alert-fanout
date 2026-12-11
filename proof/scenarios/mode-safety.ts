// A keyed worker against an unkeyed provider (channel_settings and PROVIDER_MODE both say keyed).
// The worker must not trust PROVIDER_MODE alone: it refuses to start once it reads the provider's
// live mode, and a send that names the wrong mode (or none) is refused with 412 before anything is
// accepted. Then the provider's mode changes under a running keyed worker: the first refused send
// stops the worker (exit 1) with nothing accepted and no delivery failed or uncertain, and a worker
// against the right mode afterwards sends every delivery exactly once.
import type { Channel } from "../../contracts/alerts.ts";
import {
  EXPECTED_MODE_HEADER,
  SendMessageError,
  type ProviderMode,
} from "../../contracts/fake-provider.ts";
import { createHash } from "node:crypto";
import { defineScenario } from "../lib/scenario.ts";
import {
  CALM,
  assertOracle,
  controlProvider,
  countBy,
  insertGridResidents,
  logLines,
  postAlert,
  readDeliveries,
  readLedger,
  readProgress,
  sameJson,
  startApi,
  startProvider,
  startRole,
  startStack,
  until,
  waitForExit,
} from "../lib/stack.ts";

const RESIDENTS = 20;
const CHANNELS: Channel[] = ["sms"];
const sorted = (xs: string[]) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export default defineScenario({
  name: "mode-safety",
  description:
    "Keyed worker, unkeyed provider: the worker refuses to start, a send naming the wrong mode is refused with no acceptance, and a live mode change stops a running worker",
  covers: [
    "app/worker/**",
    "app/fake-provider/**",
    "adapters/provider/**",
    "contracts/fake-provider.ts",
    "core/provider-result.ts",
    "core/attempt.ts",
  ],
  async run(ctx) {
    const stack = await startStack(ctx, { sms: "keyed" });
    await insertGridResidents(stack.owner, RESIDENTS, CHANNELS);
    const api = await startApi(ctx, stack);
    const provider = await startProvider(ctx, {
      channel: "sms",
      mode: "unkeyed",
      seed: ctx.seed,
      receiptUrl: `${api.base}/receipts/sms`,
      chaos: CALM,
    });
    const env: Record<string, string> = { ...stack.env, FAKE_SMS_URL: provider.base };
    const workerEnv = (mode: ProviderMode): Record<string, string> => ({
      ...env,
      CHANNEL: "sms",
      PROVIDER_MODE: mode,
      PROVIDER_CHECK_WAIT_MS: "0",
      QUOTA_RATE_PER_SECOND: "1000",
      QUOTA_BURST: "50",
      WORKER_PREFETCH: "1",
      WORKER_CONCURRENCY: "4",
      SEND_TIMEOUT_MS: "1000",
      LEASE_MARGIN_MS: "500",
      LEASE_MS: "4000",
    });

    // 1. Startup: a keyed worker reads the provider's live mode (unkeyed) and refuses to start.
    const refused = await startRole(ctx, "worker-sms-refused", "worker", workerEnv("keyed"), false);
    await ctx.time("startup-refusal", () => waitForExit(refused, 30_000));
    const fatal = logLines(refused).find((l) => l["msg"] === "fatal");
    const started = logLines(refused).some((l) => l["msg"] === "worker started");
    const atStartup = await readLedger(provider.base);
    ctx.assert(
      "startup: a keyed worker against an unkeyed provider exits 1 with a mode mismatch and sends nothing",
      refused.child.exitCode === 1 &&
        !started &&
        String(fatal?.["error"]).startsWith("ModeMismatchError: provider is sms unkeyed") &&
        atStartup.attempts.length === 0 &&
        atStartup.acceptances.length === 0,
      { exitCode: refused.child.exitCode, fatal, attempts: atStartup.attempts.length },
    );

    // 2. A direct send naming the wrong mode, or none, is refused before acceptance.
    const keyOf = (n: number) =>
      createHash("sha256").update(`mode-safety-${n}:resident-${n}:sms`).digest("hex");
    const direct = async (n: number, expected: string | null) => {
      const key = keyOf(n);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "idempotency-key": key,
      };
      if (expected !== null) headers[EXPECTED_MODE_HEADER] = expected;
      const res = await fetch(`${provider.base}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          channel: "sms",
          to: "+999000000001",
          title: "Test alert",
          body: "Synthetic test message.",
          clientReference: key,
        }),
      });
      return { key, status: res.status, body: SendMessageError.safeParse(await res.json()) };
    };
    const wrong = await direct(1, "keyed");
    const missing = await direct(2, null);
    const afterDirect = await readLedger(provider.base);
    ctx.assert(
      "direct send: expected mode keyed (or no header) at an unkeyed provider gets 412 mode_mismatch; the ledger has zero acceptances",
      [wrong, missing].every(
        (r) =>
          r.status === 412 &&
          r.body.success &&
          r.body.data.error === "mode_mismatch" &&
          r.body.data.providerMode === "unkeyed",
      ) &&
        sameJson(
          afterDirect.attempts.map((a) => [a.result, a.idempotencyKey]),
          [
            ["mode_mismatch", wrong.key],
            ["mode_mismatch", missing.key],
          ],
        ) &&
        afterDirect.acceptances.length === 0,
      {
        statuses: [wrong.status, missing.status],
        attempts: afterDirect.attempts.map((a) => a.result),
        acceptances: afterDirect.acceptances.length,
      },
    );
    // The same send naming the live mode is accepted: the refusals above are about the mode only.
    const right = await direct(3, "unkeyed");
    ctx.assert("direct send: naming the live mode (unkeyed) is accepted", right.status === 202, {
      status: right.status,
    });

    // 3. The provider is keyed when a keyed worker starts, then switches to unkeyed under it.
    await controlProvider(provider.base, { reset: true, mode: "keyed" });
    await startRole(ctx, "receipts", "receipts", env);
    await startRole(ctx, "dispatcher", "dispatcher", env);
    await startRole(ctx, "fanout", "fanout", {
      ...env,
      FANOUT_CHUNK_SIZE: "200",
      FANOUT_BATCH_SIZE: "5",
    });
    const running = await startRole(ctx, "worker-sms-live", "worker", workerEnv("keyed"));
    await controlProvider(provider.base, { mode: "unkeyed" });
    const alertId = await postAlert(api.base, CHANNELS);
    await ctx.time("live-stop", () => waitForExit(running, 60_000));
    const lines = logLines(running);
    const stopped = lines.filter((l) => l["msg"] === "provider mode mismatch: stopping");
    const live = await readLedger(provider.base);
    const rows = await readDeliveries(stack.owner, alertId);
    const refusedRows = rows.filter((r) => r.attempt_no === 2);
    ctx.assert(
      "live change: the running keyed worker stops with exit 1 at the first refused send",
      running.child.exitCode === 1 &&
        stopped.length >= 1 &&
        lines.some((l) => l["msg"] === "fatal" && String(l["error"]).includes("live mode unkeyed")),
      { exitCode: running.child.exitCode, refusedSends: stopped.length },
    );
    ctx.assert(
      "live change: zero acceptances; every provider attempt is mode_mismatch; each refused delivery is queued(2), none failed, unknown or uncertain",
      live.acceptances.length === 0 &&
        live.attempts.length >= 1 &&
        live.attempts.every((a) => a.result === "mode_mismatch") &&
        rows.length === RESIDENTS &&
        rows.every((r) => r.attempt_state === "queued" && !r.attempt_uncertain) &&
        sameJson(
          sorted(refusedRows.map((r) => r.delivery_key)),
          sorted(live.attempts.map((a) => a.idempotencyKey ?? "")),
        ),
      {
        attempts: live.attempts.length,
        acceptances: live.acceptances.length,
        states: countBy(rows, (r) => `${r.attempt_state}(${r.attempt_no})`),
      },
    );

    // 4. Back to keyed: a keyed worker starts and sends every delivery once.
    await controlProvider(provider.base, { mode: "keyed" });
    await startRole(ctx, "worker-sms", "worker", workerEnv("keyed"));
    const settled = await until(ctx, "settle", 60_000, async () => {
      const p = await readProgress(api.base, alertId);
      return p.fanoutDone && p.totals.total === RESIDENTS && p.totals.accepted === RESIDENTS;
    });
    const final = await readDeliveries(stack.owner, alertId);
    const ledger = await readLedger(provider.base);
    ctx.assert(
      "after the provider is keyed again, every delivery is accepted with one acceptance per key",
      settled &&
        ledger.acceptances.length === RESIDENTS &&
        new Set(ledger.acceptances.map((a) => a.idempotencyKey)).size === RESIDENTS,
      { settled, acceptances: ledger.acceptances.length },
    );
    assertOracle(ctx, "after recovery", final, [ledger], false);

    const summary = {
      seed: ctx.seed,
      startupExitCode: refused.child.exitCode,
      liveExitCode: running.child.exitCode,
      refusedSends: live.attempts.length,
      final: countBy(final, (r) => r.attempt_state),
      ledgerAttempts: countBy(ledger.attempts, (a) => a.result),
    };
    ctx.artifact("counts.json", JSON.stringify(summary, null, 2));
    ctx.log("counts", summary);
  },
});
