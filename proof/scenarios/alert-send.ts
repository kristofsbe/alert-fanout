// One alert end to end on the local stack, with every role as a real `node app/<role>/main.ts`
// process: api, fanout, dispatcher, a worker per channel, receipts, reaper, and a fake provider
// per channel (sms and push keyed, email unkeyed) with light chaos (429, 503, 500 after accept,
// hung responses, duplicate and reordered receipts). After the system settles, the database is
// checked against the providers' ledgers (the oracle) and an independent PostGIS selection.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hc } from "hono/client";
import { createDb } from "../../adapters/db/client.ts";
import { migrate } from "../../adapters/db/migrate.ts";
import { seedResidents } from "../../adapters/db/seed.ts";
import type { AppType } from "../../app/api/app.ts";
import {
  AlertProgress,
  CreateAlertAccepted,
  UnreachablePage,
  type Channel,
  type CreateAlertRequest,
  type ProgressCounts,
} from "../../contracts/alerts.ts";
import {
  Ledger,
  type ChaosConfig,
  type LedgerAcceptance,
  type ProviderMode,
} from "../../contracts/fake-provider.ts";
import { deliveryKey } from "../../core/key.ts";
import { composeUp } from "../lib/compose.ts";
import { killPid, startNode, waitForHttp, type Started } from "../lib/process.ts";
import { defineScenario, type ScenarioContext } from "../lib/scenario.ts";

const RESIDENTS = 2000;
/** Fixed: the town is the same on every run; the providers' chaos follows the run seed. */
const RESIDENT_SEED = 20261211;
const BORDER_RESIDENT_ID = RESIDENTS + 1;
const SETTLE_TIMEOUT_MS = 180_000;
const APP_PASSWORD = "local-only";
const CHANNELS: Channel[] = ["sms", "email", "push"];
const MODES: Record<Channel, ProviderMode> = { sms: "keyed", email: "unkeyed", push: "keyed" };

// A pentagon inside the seeded bounding box. Its south edge is horizontal (lat 51.00), so a point
// on it is exactly on the border with no rounding.
const AREA: CreateAlertRequest["area"] = {
  type: "Polygon",
  coordinates: [
    [
      [4.42, 51.0],
      [4.5, 51.0],
      [4.52, 51.04],
      [4.46, 51.07],
      [4.4, 51.04],
      [4.42, 51.0],
    ],
  ],
};
const BORDER_POINT = { lon: 4.46, lat: 51.0 };

const CHAOS: Partial<ChaosConfig> = {
  // Provider quota with a smaller burst than the workers' bucket: the first burst gets some 429s.
  ratePerSecond: 400,
  burst: 10,
  latencyMs: { min: 0, max: 15 },
  failBeforeAccept: 0.03,
  failAfterAccept: 0.02,
  hangAfterAccept: 0.01,
  hangMs: 2_500,
  terminalFailed: 0.1,
  noReceipt: 0.05,
  duplicateReceipt: 0.2,
  reorderReceipts: 0.2,
  receiptDelayMs: { min: 0, max: 300 },
};

const entry = (role: string) => resolve(import.meta.dirname, `../../app/${role}/main.ts`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForLog(p: Started, pattern: RegExp, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pattern.test(readFileSync(p.logPath, "utf8"))) return;
    if (p.child.exitCode !== null) throw new Error(`${p.logPath}: exited ${p.child.exitCode}`);
    await pause(100);
  }
  throw new Error(`${p.logPath}: no ${String(pattern)} within ${timeoutMs} ms`);
}

/** Collects `progress` events from the SSE endpoint until aborted. */
function followProgress(url: string) {
  const events: AlertProgress[] = [];
  const invalid: string[] = [];
  const controller = new AbortController();
  const done = (async () => {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`SSE ${res.status}`);
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk as Uint8Array, { stream: true });
      let end: number;
      while ((end = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, end);
        buf = buf.slice(end + 2);
        const lines = block.split("\n");
        if (!lines.includes("event: progress")) continue;
        const data = lines
          .filter((l) => l.startsWith("data: "))
          .map((l) => l.slice(6))
          .join("\n");
        const parsed = AlertProgress.safeParse(JSON.parse(data));
        if (parsed.success) events.push(parsed.data);
        else invalid.push(data);
      }
    }
  })().catch((e: unknown) => {
    if (!controller.signal.aborted) throw e;
  });
  return { events, invalid, stop: () => controller.abort(), done };
}

type DeliveryRow = {
  delivery_key: string;
  channel: Channel;
  resident_id: number;
  attempt_state: "queued" | "sending" | "accepted" | "failed" | "unknown";
  attempt_no: number;
  attempt_uncertain: boolean;
  provider_message_id: string | null;
  outcome_state: "sent" | "delivered" | "failed" | null;
};

function recount(rows: DeliveryRow[]): ProgressCounts {
  const c: ProgressCounts = {
    total: rows.length,
    queued: 0,
    sending: 0,
    accepted: 0,
    failed: 0,
    unknown: 0,
    outcomeSent: 0,
    outcomeDelivered: 0,
    outcomeFailed: 0,
  };
  for (const r of rows) {
    c[r.attempt_state] += 1;
    if (r.outcome_state === "sent") c.outcomeSent += 1;
    if (r.outcome_state === "delivered") c.outcomeDelivered += 1;
    if (r.outcome_state === "failed") c.outcomeFailed += 1;
  }
  return c;
}

const countBy = <T>(items: readonly T[], f: (t: T) => string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const i of items) out[f(i)] = (out[f(i)] ?? 0) + 1;
  return out;
};

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function startProviders(ctx: ScenarioContext, apiBase: string) {
  const providers = {} as Record<Channel, { base: string; proc: Started }>;
  for (const ch of CHANNELS) {
    const port = await ctx.freePort();
    const proc = startNode(ctx, `fake-${ch}`, entry("fake-provider"), {
      PORT: String(port),
      CHANNEL: ch,
      MODE: MODES[ch],
      SEED: String(ctx.seed + CHANNELS.indexOf(ch)),
      RECEIPT_URL: `${apiBase}/receipts/${ch}`,
      CHAOS_JSON: JSON.stringify(CHAOS),
    });
    providers[ch] = { base: `http://127.0.0.1:${port}`, proc };
  }
  for (const ch of CHANNELS) await waitForHttp(`${providers[ch].base}/v1/health`);
  return providers;
}

async function readLedger(base: string): Promise<Ledger> {
  return Ledger.parse(await (await fetch(`${base}/v1/ledger`)).json());
}

export default defineScenario({
  name: "alert-send",
  description:
    "One alert through every real entry point with light provider chaos; the database matches the provider ledgers and an independent PostGIS selection",
  covers: ["app/**", "adapters/**", "core/**", "contracts/**"],
  async run(ctx) {
    const stack = await composeUp(ctx, ["postgres", "rabbitmq", "valkey"]);
    const ownerUrl = stack.postgresUrl ?? "";
    const owner = createDb(ownerUrl, { max: 2 });
    ctx.onCleanup(() => owner.end());

    await ctx.time("migrate-seed", async () => {
      await migrate(owner, { appPassword: APP_PASSWORD });
      await seedResidents(owner, { count: RESIDENTS, seed: RESIDENT_SEED });
      await owner`
        insert into residents (id, address, location, phone, email, push_token, channels)
        values (${BORDER_RESIDENT_ID}, 'Border street nr 1',
                ST_SetSRID(ST_MakePoint(${BORDER_POINT.lon}, ${BORDER_POINT.lat}), 4326),
                '+999000099999', 'border@example.test', 'push-border', '{sms,email,push}')`;
      // The delivery mode is configuration that must match each provider (channel_settings;
      // copied onto the alert at creation). The migration defaults every channel to keyed.
      for (const ch of CHANNELS) {
        await owner`update channel_settings set mode = ${MODES[ch]}::delivery_mode where channel = ${ch}::channel`;
      }
    });

    // Independent selection: the posted GeoJSON straight into ST_Covers, not the stored alert.
    const eligible = await owner<{ id: number; channel: Channel }[]>`
      select r.id, c.ch::text as channel
        from residents r cross join lateral unnest(r.channels) as c(ch)
       where ST_Covers(ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(AREA)}::text), 4326), r.location)
       order by r.id, c.ch`;

    const pg = new URL(ownerUrl);
    const amqp = new URL(stack.amqpUrl ?? "");
    const apiPort = await ctx.freePort();
    const apiBase = `http://127.0.0.1:${apiPort}`;
    const providers = await startProviders(ctx, apiBase);
    const common: Record<string, string> = {
      PGHOST: pg.hostname,
      PGPORT: pg.port,
      PGDATABASE: "alert_fanout",
      PGUSER: "af_app",
      PGPASSWORD: APP_PASSWORD,
      RABBITMQ_ENDPOINT: `amqp://${amqp.host}`,
      RABBITMQ_USERNAME: "af",
      RABBITMQ_PASSWORD: "local-only",
      VALKEY_URL: stack.valkeyUrl ?? "",
      FAKE_SMS_URL: providers.sms.base,
      FAKE_EMAIL_URL: providers.email.base,
      FAKE_PUSH_URL: providers.push.base,
      SHUTDOWN_GRACE_MS: "15000",
    };
    const apps: Record<string, Started> = {};
    apps["api"] = startNode(ctx, "api", entry("api"), {
      ...common,
      PORT: String(apiPort),
      PROGRESS_INTERVAL_MS: "200",
    });
    apps["receipts"] = startNode(ctx, "receipts", entry("receipts"), common);
    apps["reaper"] = startNode(ctx, "reaper", entry("reaper"), common);
    for (const ch of CHANNELS) {
      apps[`worker-${ch}`] = startNode(ctx, `worker-${ch}`, entry("worker"), {
        ...common,
        CHANNEL: ch,
        PROVIDER_MODE: MODES[ch],
        QUOTA_RATE_PER_SECOND: "300",
        QUOTA_BURST: "30",
        WORKER_CONCURRENCY: "16",
        SEND_TIMEOUT_MS: "800",
        LEASE_MS: "30000",
      });
    }
    apps["dispatcher"] = startNode(ctx, "dispatcher", entry("dispatcher"), common);
    apps["fanout"] = startNode(ctx, "fanout", entry("fanout"), {
      ...common,
      FANOUT_CHUNK_SIZE: "200",
      FANOUT_BATCH_SIZE: "100",
    });
    await ctx.time("startup", async () => {
      await waitForHttp(`${apiBase}/health`, 30_000);
      for (const [name, p] of Object.entries(apps)) {
        if (name !== "api") await waitForLog(p, /"msg":"\w+ (started|consumer started)"/);
      }
    });
    ctx.assert("every role starts from node app/<role>/main.ts", true, {
      pids: Object.fromEntries(Object.entries(apps).map(([n, p]) => [n, p.pid])),
    });

    const client = hc<AppType>(apiBase);
    const created = await client.alerts.$post({
      json: {
        area: AREA,
        message: { title: "Test alert", body: "Synthetic test message. Shelter in place." },
        channels: CHANNELS,
      },
    });
    const createdRaw: unknown = await created.json();
    const createdBody = CreateAlertAccepted.safeParse(createdRaw);
    ctx.assert(
      "POST /alerts (typed hc) returns 202",
      created.status === 202 && createdBody.success,
      createdRaw,
    );
    if (!createdBody.success) return;
    const alertId = createdBody.data.alertId;
    const sse = followProgress(`${apiBase}/alerts/${alertId}/progress/stream`);
    const frozenModes = await owner<{ channel: Channel; mode: ProviderMode }[]>`
      select channel::text as channel, mode::text as mode from alert_channels
       where alert_id = ${alertId} order by channel`;
    ctx.assert(
      "the alert froze each channel's mode as the provider runs it (sms, push keyed; email unkeyed)",
      frozenModes.length === CHANNELS.length &&
        frozenModes.every((m) => MODES[m.channel] === m.mode),
      frozenModes,
    );

    // Settled: fan-out done, every expected delivery exists and none is queued or sending, every
    // provider has emitted all its receipts, and each emitted copy is in receipts_log.
    const readProgress = async () => {
      const res = await client.alerts[":id"].progress.$get({ param: { id: alertId } });
      return AlertProgress.parse(await res.json());
    };
    const receiptCopies = async () => {
      const rows = await owner<{ channel: Channel; copies: number }[]>`
        select channel::text as channel, sum(1 + duplicate_count)::int8 as copies
          from receipts_log group by channel`;
      return Object.fromEntries(rows.map((r) => [r.channel, r.copies])) as Partial<
        Record<Channel, number>
      >;
    };
    const settled = await ctx.time("settle", async () => {
      const deadline = Date.now() + SETTLE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await pause(500);
        const p = await readProgress();
        if (!p.fanoutDone || p.totals.total !== eligible.length) continue;
        if (p.totals.queued + p.totals.sending > 0) continue;
        const ledgers = await Promise.all(CHANNELS.map((ch) => readLedger(providers[ch].base)));
        if (ledgers.some((l) => l.pendingReceipts > 0)) continue;
        const copies = await receiptCopies();
        const flushed = ledgers.every(
          (l) =>
            (copies[l.channel] ?? 0) >=
            l.acceptances.reduce((n, a) => n + a.receiptsEmitted.length, 0),
        );
        if (flushed) return true;
      }
      return false;
    });
    ctx.assert("system settles within the timeout", settled, { timeoutMs: SETTLE_TIMEOUT_MS });
    // Two more stream intervals so the last change reaches the SSE client.
    await pause(1_000);
    sse.stop();
    await sse.done;

    const rows = await owner<DeliveryRow[]>`
      select delivery_key, channel::text as channel, resident_id, attempt_state::text as attempt_state,
             attempt_no, attempt_uncertain, provider_message_id, outcome_state::text as outcome_state
        from deliveries where alert_id = ${alertId} order by id`;
    const ledgers = Object.fromEntries(
      await Promise.all(CHANNELS.map(async (ch) => [ch, await readLedger(providers[ch].base)])),
    ) as Record<Channel, Ledger>;
    for (const ch of CHANNELS) ctx.artifact(`ledger-${ch}.json`, JSON.stringify(ledgers[ch]));

    // 1. Targeting.
    const expectedKeys = new Set(
      eligible.map((e) => deliveryKey(alertId, String(e.id), e.channel) as string),
    );
    const dbKeys = new Set(rows.map((r) => r.delivery_key));
    ctx.assert(
      "delivery keys = the independent PostGIS selection (one per resident and preferred channel)",
      expectedKeys.size > 0 &&
        dbKeys.size === rows.length &&
        dbKeys.size === expectedKeys.size &&
        [...expectedKeys].every((k) => dbKeys.has(k)),
      { expected: expectedKeys.size, deliveries: rows.length },
    );
    const border = rows.filter((r) => r.resident_id === BORDER_RESIDENT_ID).map((r) => r.channel);
    ctx.assert(
      "the resident exactly on the area border gets all three channels",
      sameJson(border.sort(), ["email", "push", "sms"]),
      { border },
    );
    ctx.assert(
      "no delivery is left queued or sending",
      rows.every((r) => r.attempt_state !== "queued" && r.attempt_state !== "sending"),
      countBy(rows, (r) => r.attempt_state),
    );

    // 2. The oracle.
    const byKey = new Map(rows.map((r) => [r.delivery_key, r]));
    const accByKey = new Map<string, LedgerAcceptance[]>();
    for (const ch of CHANNELS) {
      for (const a of ledgers[ch].acceptances) {
        accByKey.set(a.idempotencyKey, [...(accByKey.get(a.idempotencyKey) ?? []), a]);
      }
    }
    const allAcceptances = CHANNELS.flatMap((ch) => ledgers[ch].acceptances);
    const attemptedKeys = new Set(
      CHANNELS.flatMap((ch) => ledgers[ch].attempts.map((a) => a.idempotencyKey)),
    );
    ctx.assert(
      "the providers saw every delivery key (nothing skipped the provider)",
      [...dbKeys].every((k) => attemptedKeys.has(k)),
      { attempted: attemptedKeys.size },
    );
    ctx.assert(
      "at most one ledger acceptance per delivery key, in every channel and mode",
      allAcceptances.length > 0 && [...accByKey.values()].every((list) => list.length === 1),
      { acceptances: allAcceptances.length, keys: accByKey.size },
    );
    const acceptedRows = rows.filter((r) => r.attempt_state === "accepted");
    const mismatched = acceptedRows.filter((r) => {
      const a = accByKey.get(r.delivery_key)?.[0];
      return (
        a === undefined || a.providerMessageId !== r.provider_message_id || a.channel !== r.channel
      );
    });
    ctx.assert(
      "every accepted delivery has a ledger acceptance with the same key, channel and providerMessageId",
      acceptedRows.length > 0 && mismatched.length === 0,
      { accepted: acceptedRows.length, mismatched: mismatched.slice(0, 5) },
    );
    const badAcceptances = allAcceptances.filter((a) => {
      const r = byKey.get(a.idempotencyKey);
      return (
        r === undefined ||
        r.channel !== a.channel ||
        (r.attempt_state !== "accepted" && r.attempt_state !== "unknown")
      );
    });
    ctx.assert(
      "every ledger acceptance belongs to a delivery that is accepted or unknown (never failed, queued or sending)",
      badAcceptances.length === 0,
      {
        bad: badAcceptances.slice(0, 5).map((a) => ({
          key: a.idempotencyKey,
          state: byKey.get(a.idempotencyKey)?.attempt_state,
        })),
      },
    );
    const outcomeMismatch = rows.filter((r) => {
      const a = accByKey.get(r.delivery_key)?.[0];
      return (a?.terminalStatus ?? null) !== r.outcome_state;
    });
    ctx.assert(
      "after the receipt flush, every outcome equals the ledger's terminalStatus (none without an acceptance)",
      outcomeMismatch.length === 0,
      { mismatched: outcomeMismatch.slice(0, 5) },
    );
    const unknownRows = rows.filter((r) => r.attempt_state === "unknown");
    ctx.assert(
      "every unknown delivery is uncertain and is an acceptance the provider never sent a receipt for",
      unknownRows.every(
        (r) => r.attempt_uncertain && accByKey.get(r.delivery_key)?.[0]?.terminalStatus === null,
      ),
      { unknown: unknownRows.length },
    );
    const results = countBy(
      CHANNELS.flatMap((ch) => ledgers[ch].attempts),
      (a) => a.result,
    );
    ctx.assert(
      "the chaos was exercised: 429, 503, 500 after accept and hung responses all happened",
      ["rate_limited", "failed_before_accept", "accepted_then_failed", "accepted_then_hung"].every(
        (r) => (results[r] ?? 0) > 0,
      ),
      results,
    );

    // 3. Progress: SSE, the JSON endpoint and the unreachable list against a recount.
    const final = recount(rows);
    const perChannel = CHANNELS.map((ch) => ({
      channel: ch,
      ...recount(rows.filter((r) => r.channel === ch)),
    })).filter((c) => c.total > 0);
    const lastEvent = sse.events.at(-1);
    ctx.assert(
      "the SSE stream delivered progress events; the last one equals a recount of the deliveries",
      sse.events.length >= 1 &&
        sse.invalid.length === 0 &&
        lastEvent !== undefined &&
        sameJson(lastEvent.totals, final) &&
        sameJson(lastEvent.channels, perChannel),
      {
        events: sse.events.length,
        invalid: sse.invalid.length,
        last: lastEvent?.totals,
        recount: final,
      },
    );
    const progress = await readProgress();
    ctx.assert(
      "GET /alerts/:id/progress equals the recount",
      progress.fanoutDone &&
        sameJson(progress.totals, final) &&
        sameJson(progress.channels, perChannel),
      progress.totals,
    );
    const listed: number[] = [];
    let after = 0;
    for (let page = 0; page < 1000; page++) {
      const res = await client.alerts[":id"].unreachable.$get({
        param: { id: alertId },
        query: { after: String(after), limit: "25" },
      });
      const body = UnreachablePage.parse(await res.json());
      listed.push(...body.items.map((i) => i.residentId));
      if (body.nextAfter === null) break;
      after = body.nextAfter;
    }
    const unreachable = rows.filter(
      (r) => r.attempt_state === "failed" || r.attempt_state === "unknown",
    );
    ctx.assert(
      "GET /alerts/:id/unreachable pages through exactly the failed and unknown deliveries",
      listed.length === unreachable.length &&
        sameJson(
          [...listed].sort((a, b) => a - b),
          unreachable.map((r) => r.resident_id).sort((a, b) => a - b),
        ),
      { listed: listed.length, expected: unreachable.length },
    );

    // 4. Graceful shutdown.
    const exits: Record<string, number | null> = {};
    for (const [name, p] of Object.entries(apps)) {
      await killPid(p.child, "SIGTERM");
      exits[name] = p.child.exitCode;
    }
    ctx.assert(
      "every role exits 0 on SIGTERM",
      Object.values(exits).every((c) => c === 0),
      exits,
    );

    const receiptsLog = await owner<
      { channel: Channel; result: string; n: number; dups: number }[]
    >`
      select channel::text as channel, result::text as result, count(*)::int8 as n,
             sum(duplicate_count)::int8 as dups
        from receipts_log group by 1, 2 order by 1, 2`;
    const summary = {
      seed: ctx.seed,
      residentSeed: RESIDENT_SEED,
      residents: RESIDENTS + 1,
      eligibleResidents: new Set(eligible.map((e) => e.id)).size,
      deliveries: rows.length,
      perChannel: Object.fromEntries(
        CHANNELS.map((ch) => {
          const l = ledgers[ch];
          const r = rows.filter((x) => x.channel === ch);
          return [
            ch,
            {
              mode: MODES[ch],
              deliveries: r.length,
              attemptStates: countBy(r, (x) => x.attempt_state),
              outcomes: countBy(r, (x) => x.outcome_state ?? "none"),
              ledgerAttempts: l.attempts.length,
              ledgerAttemptResults: countBy(l.attempts, (a) => a.result),
              ledgerAcceptances: l.acceptances.length,
              receiptsEmitted: l.acceptances.reduce((n, a) => n + a.receiptsEmitted.length, 0),
            },
          ];
        }),
      ),
      totals: final,
      sseEvents: sse.events.length,
      receiptsLog,
    };
    ctx.artifact("counts.json", JSON.stringify(summary, null, 2));
    ctx.log("counts", summary);
  },
});
