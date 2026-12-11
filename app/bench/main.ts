// Benchmark driver: `node app/bench/main.ts`. Runs against any deployed stack (local or AWS): it
// seeds synthetic residents if the table is empty, posts one alert covering them through the API,
// waits until every delivery has left queued/sending and the receipts have flushed, then counts
// from the database and from the providers' ledgers independently and writes bench-result.json
// and bench-result.md (method: docs/benchmark.md).
//
// Every option is a flag or an environment variable (ECS run-task overrides set variables):
//   --api-url        BENCH_API_URL (else API_INTERNAL_URL)
//   --db-url         BENCH_DATABASE_URL (else DATABASE_URL or PG*). Seeding needs the owner role;
//                    every measurement query runs in a READ ONLY transaction.
//   FAKE_<CHANNEL>_URL   each fake provider (ledger, config)
//   --rabbit-mgmt-url    BENCH_RABBIT_MGMT_URL (RabbitMQ management API; credentials from
//                        RABBITMQ_USERNAME/RABBITMQ_PASSWORD or the URL). Optional.
//   --quotas         BENCH_QUOTAS, the workers' QUOTA_RATE_PER_SECOND/QUOTA_BURST per channel,
//                    e.g. sms=350/35,email=250/25,push=200/20 (required: the formula needs them)
//   --residents      BENCH_RESIDENTS: seed this many if residents is empty (0: use existing)
//   --resident-seed  BENCH_RESIDENT_SEED (default 20261211)
//   --channels       BENCH_CHANNELS (default sms,email,push)
//   --chunk-size     FANOUT_CHUNK_SIZE of the fan-out workers (for the query plan; default 1000)
//   --timeout-s      BENCH_TIMEOUT_S (default 900), --receipt-wait-s BENCH_RECEIPT_WAIT_S (60)
//   --label          BENCH_LABEL, --environment BENCH_ENVIRONMENT (JSON: instance sizes etc.)
//   --out            BENCH_OUT (directory, default .)
// No URL or credential is logged or written to the result.
import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism, platform } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Connection } from "rabbitmq-client";
import { createDb, type Db } from "../../adapters/db/client.ts";
import { seedResidents } from "../../adapters/db/seed.ts";
import { DELIVERY_QUEUES, RECEIPTS_QUEUE } from "../../adapters/broker/topology.ts";
import { AlertProgress, Channel, CreateAlertAccepted } from "../../contracts/alerts.ts";
import { Ledger } from "../../contracts/fake-provider.ts";
import { amqpUrl, databaseUrl, providerUrl } from "../config.ts";
import {
  duplicateAcceptances,
  parseQuotas,
  quantileMs,
  round,
  theoreticalMinimumSeconds,
  type Bucket,
  type ChannelLimits,
} from "./method.ts";
import { renderMarkdown, type BenchResult, type ProviderConfig } from "./report.ts";

export const DEFAULT_RESIDENT_SEED = 20261211;

export type BenchOptions = {
  apiUrl: string;
  dbUrl: string;
  providers: Partial<Record<Channel, string>>;
  rabbitMgmt?: { url: string; username: string; password: string };
  /** Without a management URL: passive queue.declare over AMQP (ready messages only). */
  amqpUrl?: string;
  quotas: Record<string, Bucket>;
  residents: number;
  residentSeed: number;
  channels: Channel[];
  chunkSize: number;
  timeoutMs: number;
  receiptWaitMs: number;
  label: string;
  environment: unknown;
  pollMs?: number;
  queueSampleMs?: number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, init);
  if (!res.ok)
    throw new Error(`${init?.method ?? "GET"} ${new URL(url).pathname}: HTTP ${res.status}`);
  return res.json();
}

/** The provider's live config: POST /v1/_control with an empty body changes nothing and echoes it. */
async function providerConfig(base: string): Promise<ProviderConfig & { pendingReceipts: number }> {
  const raw = (await getJson(`${base}/v1/_control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })) as { mode: string; pendingReceipts: number; chaos: Omit<ProviderConfig, "mode"> };
  const c = raw.chaos;
  return {
    mode: raw.mode,
    ratePerSecond: c.ratePerSecond,
    burst: c.burst,
    latencyMs: c.latencyMs,
    failBeforeAccept: c.failBeforeAccept,
    failAfterAccept: c.failAfterAccept,
    hangAfterAccept: c.hangAfterAccept,
    noReceipt: c.noReceipt,
    pendingReceipts: raw.pendingReceipts,
  };
}

/**
 * Samples the delivery and receipt queues' depth: from the RabbitMQ management API (messages =
 * ready + unacked), or, without one, by passive queue.declare over AMQP (ready messages only;
 * Amazon MQ's management port is not open to the tasks).
 */
function sampleQueues(o: BenchOptions["rabbitMgmt"], amqp: string | undefined, intervalMs: number) {
  const names = [...Object.values(DELIVERY_QUEUES), RECEIPTS_QUEUE];
  const maxMessages: Record<string, number> = Object.fromEntries(names.map((n) => [n, 0]));
  const maxReady: Record<string, number> = Object.fromEntries(names.map((n) => [n, 0]));
  let samples = 0;
  let stopped = false;
  let errors = 0;
  const viaAmqp = async () => {
    if (!amqp) return;
    const conn = new Connection({ url: amqp, retryLow: 1000, retryHigh: 5000 });
    conn.on("error", () => {});
    try {
      while (!stopped) {
        try {
          for (const name of names) {
            const ok = await conn.queueDeclare({ queue: name, passive: true });
            maxMessages[name] = Math.max(maxMessages[name] ?? 0, ok.messageCount);
            maxReady[name] = Math.max(maxReady[name] ?? 0, ok.messageCount);
          }
          samples += 1;
        } catch {
          errors += 1;
        }
        await pause(intervalMs);
      }
    } finally {
      await conn.close();
    }
  };
  const loop = (async () => {
    if (!o) return viaAmqp();
    const auth = `Basic ${Buffer.from(`${o.username}:${o.password}`).toString("base64")}`;
    const base = o.url.replace(/\/$/, "");
    while (!stopped) {
      try {
        const rows = (await getJson(`${base}/api/queues/%2F?columns=name,messages,messages_ready`, {
          headers: { authorization: auth },
        })) as { name: string; messages?: number; messages_ready?: number }[];
        for (const q of rows) {
          if (!(q.name in maxMessages)) continue;
          maxMessages[q.name] = Math.max(maxMessages[q.name] ?? 0, q.messages ?? 0);
          maxReady[q.name] = Math.max(maxReady[q.name] ?? 0, q.messages_ready ?? 0);
        }
        samples += 1;
      } catch {
        errors += 1;
      }
      await pause(intervalMs);
    }
  })();
  return {
    async stop() {
      stopped = true;
      await loop;
      return { samples, errors, maxMessages, maxReady };
    },
  };
}

type Row = {
  delivery_key: string;
  channel: Channel;
  attempt_state: string;
  attempt_no: number;
  provider_message_id: string | null;
  outcome_state: string | null;
};

const countBy = <T>(items: readonly T[], f: (t: T) => string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const i of items) out[f(i)] = (out[f(i)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
};

const FANOUT_SELECTION = `select r.id from residents r
 where ST_Covers($1::geometry, r.location) and r.id > $2
 order by r.id
 limit $3`;

export async function runBench(o: BenchOptions): Promise<BenchResult> {
  const log = o.log ?? (() => {});
  const pollMs = o.pollMs ?? 500;
  const sql: Db = createDb(o.dbUrl, { max: 2, applicationName: "alert-fanout-bench" });
  try {
    return await run(o, sql, log, pollMs);
  } finally {
    await sql.end();
  }
}

async function run(
  o: BenchOptions,
  sql: Db,
  log: NonNullable<BenchOptions["log"]>,
  pollMs: number,
): Promise<BenchResult> {
  const startedAt = new Date().toISOString();
  const readOnly = <T>(fn: (tx: Db) => Promise<T>) =>
    sql.begin("read only", (tx) => fn(tx as unknown as Db)) as Promise<T>;

  // 1. Residents: seed if empty, else use what is there.
  const [existing] = await sql<{ n: number }[]>`select count(*)::int8 as n from residents`;
  let residentsSeeded = 0;
  if ((existing?.n ?? 0) === 0 && o.residents > 0) {
    const r = await seedResidents(sql, { count: o.residents, seed: o.residentSeed });
    residentsSeeded = r.count;
    log("seeded residents", { count: r.count, ms: r.ms });
  }
  const [inTable] = await sql<{ n: number }[]>`select count(*)::int8 as n from residents`;
  const residentsInTable = inTable?.n ?? 0;
  if (residentsInTable === 0) throw new Error("residents is empty (set --residents)");

  // 2. Area: the residents' bounding box, expanded a little, so the alert covers all of them.
  const [box] = await sql<{ geojson: string }[]>`
    select ST_AsGeoJSON(ST_SetSRID(ST_Expand(ST_Extent(location)::geometry, 0.001), 4326), 7) as geojson
      from residents`;
  const area = JSON.parse(box?.geojson ?? "null") as unknown;

  // 3. Configuration: the workers' quotas (input) and each provider's live config.
  const providers: Record<string, ProviderConfig> = {};
  for (const ch of o.channels) {
    const base = o.providers[ch];
    if (!base) throw new Error(`no provider URL for ${ch}`);
    const { pendingReceipts: _p, ...cfg } = await providerConfig(base);
    providers[ch] = cfg;
    if (!o.quotas[ch]) throw new Error(`no worker quota for ${ch} (--quotas)`);
  }

  // 4. POST /alerts, timed on this process's clock.
  const sampler = sampleQueues(o.rabbitMgmt, o.amqpUrl, o.queueSampleMs ?? 1000);
  const t0 = Date.now();
  const res = await fetch(`${o.apiUrl}/alerts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      area,
      message: { title: "Benchmark alert", body: "Synthetic benchmark message. No action needed." },
      channels: o.channels,
    }),
  });
  const t1 = Date.now();
  if (res.status !== 202) {
    await sampler.stop();
    throw new Error(`POST /alerts: HTTP ${res.status}`);
  }
  const alertId = CreateAlertAccepted.parse(await res.json()).alertId;
  log("alert posted", { alertId, roundTripMs: t1 - t0 });

  // 5. Done: fan-out finished and no delivery queued or sending.
  const progress = async () =>
    AlertProgress.parse(await getJson(`${o.apiUrl}/alerts/${alertId}/progress`));
  let doneAt = 0;
  let lastLog = 0;
  for (const deadline = t0 + o.timeoutMs; Date.now() < deadline; await pause(pollMs)) {
    const p = await progress();
    if (Date.now() - lastLog > 10_000) {
      lastLog = Date.now();
      log("progress", { fanoutDone: p.fanoutDone, ...p.totals });
    }
    if (p.fanoutDone && p.totals.total > 0 && p.totals.queued + p.totals.sending === 0) {
      doneAt = Date.now();
      break;
    }
  }
  if (doneAt === 0) {
    await sampler.stop();
    throw new Error(`not done within ${o.timeoutMs} ms`);
  }
  log("deliveries settled", { afterMs: doneAt - t0 });

  // 6. Receipts: providers have emitted everything, and the DB outcome counts stopped moving.
  let pendingAtEnd = 0;
  const receiptDeadline = Date.now() + o.receiptWaitMs;
  while (Date.now() < receiptDeadline) {
    const pend = await Promise.all(
      o.channels.map(async (ch) => (await providerConfig(o.providers[ch] ?? "")).pendingReceipts),
    );
    pendingAtEnd = pend.reduce((a, b) => a + b, 0);
    if (pendingAtEnd === 0) break;
    await pause(pollMs);
  }
  let stable = 0;
  let last = "";
  while (stable < 3 && Date.now() < receiptDeadline) {
    const p = await progress();
    const now = JSON.stringify([
      p.totals.outcomeSent,
      p.totals.outcomeDelivered,
      p.totals.outcomeFailed,
      p.totals.unknown,
    ]);
    stable = now === last ? stable + 1 : 0;
    last = now;
    await pause(pollMs);
  }
  const queues = await sampler.stop();

  // 7. Database readout (read only).
  const db = await readOnly(async (tx) => {
    const rows = await tx<Row[]>`
      select delivery_key, channel::text as channel, attempt_state::text as attempt_state,
             attempt_no, provider_message_id, outcome_state::text as outcome_state
        from deliveries where alert_id = ${alertId}`;
    // Independent selection: residents covered by the stored area and their preferred channels
    // among the alert's, counted without the deliveries table.
    const selection = await tx<{ channel: Channel; residents: number; keys: number }[]>`
      with sel as (
        select r.id, r.channels from residents r, alerts a
         where a.id = ${alertId} and ST_Covers(a.area, r.location))
      select c.ch::text as channel, count(distinct s.id)::int8 as residents, count(*)::int8 as keys
        from sel s cross join lateral unnest(s.channels) as c(ch)
       where c.ch = any(${o.channels}::channel[])
       group by c.ch`;
    const [sel] = await tx<{ n: number }[]>`
      select count(*)::int8 as n from residents r, alerts a
       where a.id = ${alertId} and ST_Covers(a.area, r.location)`;
    const [created] = await tx<{ ms: number }[]>`
      select (extract(epoch from created_at) * 1000)::float8 as ms from alerts where id = ${alertId}`;
    const [geom] = await tx<{ hex: string }[]>`
      select encode(ST_AsEWKB(area), 'hex') as hex from alerts where id = ${alertId}`;
    const plan = await tx.unsafe<{ "QUERY PLAN": string }[]>(
      `explain (analyze, buffers, format text) ${FANOUT_SELECTION}`,
      [geom?.hex ?? "", 0, o.chunkSize],
    );
    return {
      rows,
      selection,
      residentsSelected: sel?.n ?? 0,
      createdMs: created?.ms ?? 0,
      plan: plan.map((p) => p["QUERY PLAN"]).join("\n"),
    };
  });

  // 8. Ledgers.
  const ledgers = await Promise.all(
    o.channels.map(async (ch) => Ledger.parse(await getJson(`${o.providers[ch]}/v1/ledger`))),
  );

  // 9. Arithmetic.
  const keys = new Set(db.rows.map((r) => r.delivery_key));
  const rowByKey = new Map(db.rows.map((r) => [r.delivery_key, r]));
  const eligibleByChannel: Record<string, number> = Object.fromEntries(
    o.channels.map((ch) => [ch, db.selection.find((s) => s.channel === ch)?.keys ?? 0]),
  );
  const eligible = Object.values(eligibleByChannel).reduce((a, b) => a + b, 0);
  const limits: Record<string, ChannelLimits> = {};
  for (const ch of o.channels) {
    const p = providers[ch];
    const w = o.quotas[ch];
    limits[ch] = {
      buckets: [
        ...(w ? [w] : []),
        ...(p ? [{ ratePerSecond: p.ratePerSecond, burst: p.burst }] : []),
      ],
    };
  }
  const minimumAll = theoreticalMinimumSeconds(eligibleByChannel, limits, 1);
  const minimumP95 = theoreticalMinimumSeconds(eligibleByChannel, limits, 0.95);

  const latencies: number[] = [];
  const perChannel: BenchResult["perChannel"] = {};
  const acceptedKeys: string[] = [];
  let dupKeyed = 0;
  let dupUnkeyed = 0;
  const duplicatedKeys: string[] = [];
  let ledgerAttempts = 0;
  const attemptsAll: { key: string | null; result: string }[] = [];
  let terminalInLedgers = 0;
  let ledgerAcceptedButNotInDb = 0;
  const ledgerAcc = new Map<string, { pmid: string; channel: string }>();
  for (const l of ledgers) {
    const mine = l.acceptances.filter((a) => keys.has(a.idempotencyKey));
    const attempts = l.attempts.filter(
      (a) => a.idempotencyKey !== null && keys.has(a.idempotencyKey),
    );
    ledgerAttempts += attempts.length;
    for (const a of attempts) attemptsAll.push({ key: a.idempotencyKey, result: a.result });
    const d = duplicateAcceptances(mine.map((a) => a.idempotencyKey));
    if (l.mode === "keyed") dupKeyed += d.duplicates;
    else dupUnkeyed += d.duplicates;
    duplicatedKeys.push(...d.duplicatedKeys);
    for (const a of mine) {
      acceptedKeys.push(a.idempotencyKey);
      latencies.push(Date.parse(a.acceptedAt) - t0);
      if (a.terminalStatus !== null) terminalInLedgers += 1;
      if (!ledgerAcc.has(a.idempotencyKey)) {
        ledgerAcc.set(a.idempotencyKey, { pmid: a.providerMessageId, channel: a.channel });
      }
      const r = rowByKey.get(a.idempotencyKey);
      if (r?.attempt_state !== "accepted" && r?.attempt_state !== "unknown")
        ledgerAcceptedButNotInDb += 1;
    }
    const rows = db.rows.filter((r) => r.channel === l.channel);
    perChannel[l.channel] = {
      mode: l.mode,
      eligible: eligibleByChannel[l.channel] ?? 0,
      deliveries: rows.length,
      ledgerAttempts: attempts.length,
      ledgerAcceptances: mine.length,
      distinctAcceptances: d.distinct,
      duplicateAcceptances: d.duplicates,
      dbAccepted: rows.filter((r) => r.attempt_state === "accepted").length,
      unknown: rows.filter((r) => r.attempt_state === "unknown").length,
      terminalReceipts: rows.filter(
        (r) => r.outcome_state === "delivered" || r.outcome_state === "failed",
      ).length,
      minimumSeconds: round(
        theoreticalMinimumSeconds({ [l.channel]: eligibleByChannel[l.channel] ?? 0 }, limits, 1),
      ),
    };
  }
  const dup = duplicateAcceptances(acceptedKeys);
  const accepted = db.rows.filter((r) => r.attempt_state === "accepted");
  const dbAcceptedNotInLedger = accepted.filter((r) => {
    const a = ledgerAcc.get(r.delivery_key);
    return a === undefined || a.pmid !== r.provider_message_id || a.channel !== r.channel;
  }).length;
  const unknown = db.rows.filter((r) => r.attempt_state === "unknown").length;
  const attemptedKeys = new Set(attemptsAll.map((a) => a.key));
  const q = (p: number) => {
    const v = quantileMs(latencies, eligible, p);
    return v === null ? null : round(v / 1000);
  };
  const p95 = q(0.95);
  const p100 = q(1);
  const selectionKeys = db.selection.reduce((n, s) => n + s.keys, 0);

  return {
    schema: "alert-fanout/bench-result@1",
    label: o.label,
    startedAt,
    alertId,
    environment: o.environment,
    driver: { node: process.version, platform: platform(), cpus: availableParallelism() },
    config: { channels: o.channels, workerQuotas: o.quotas, providers },
    counts: {
      residentsInTable,
      residentsSeeded,
      residentsSelected: db.residentsSelected,
      eligibleDeliveryKeys: eligible,
      deliveries: db.rows.length,
      deliveriesMatchSelection: db.rows.length === selectionKeys && keys.size === db.rows.length,
      attemptStates: countBy(db.rows, (r) => r.attempt_state),
    },
    acceptances: {
      ledgerTotal: acceptedKeys.length,
      distinct: dup.distinct,
      duplicates: dup.duplicates,
      duplicatesKeyed: dupKeyed,
      duplicatesUnkeyed: dupUnkeyed,
      duplicatedKeys: duplicatedKeys.slice(0, 20),
      dbAccepted: accepted.length,
      dbAcceptedNotInLedger,
      ledgerAcceptedButNotInDb,
    },
    unknown: {
      count: unknown,
      denominator: db.rows.length,
      ratio: db.rows.length === 0 ? 0 : round(unknown / db.rows.length, 6),
    },
    receipts: {
      terminalInDb: db.rows.filter(
        (r) => r.outcome_state === "delivered" || r.outcome_state === "failed",
      ).length,
      terminalInLedgers,
      pendingAtEnd,
    },
    attempts: {
      ledgerAttempts,
      byResult: countBy(attemptsAll, (a) => a.result),
      retries: ledgerAttempts - attemptedKeys.size,
      dbAttemptNumbersBeyondFirst: db.rows.reduce((n, r) => n + r.attempt_no - 1, 0),
    },
    timing: {
      postRoundTripMs: t1 - t0,
      dbCreatedMinusPostMs: round(db.createdMs - t0),
      negativeLatencies: latencies.filter((l) => l < 0).length,
      p50Seconds: q(0.5),
      p95Seconds: p95,
      p99Seconds: q(0.99),
      p100Seconds: p100,
      minimumP95Seconds: round(minimumP95),
      minimumAllSeconds: round(minimumAll),
      overheadP95Seconds: p95 === null ? null : round(p95 - minimumP95),
      overheadP95Ratio: p95 === null || minimumP95 === 0 ? null : round(p95 / minimumP95),
      overheadAllSeconds: p100 === null ? null : round(p100 - minimumAll),
      doneAfterSeconds: round((doneAt - t0) / 1000),
    },
    queues: {
      source: o.rabbitMgmt
        ? "RabbitMQ management API, GET /api/queues/%2F (messages = ready + unacked)"
        : o.amqpUrl
          ? "passive queue.declare over AMQP (messageCount = ready messages only)"
          : "not sampled",
      sampleIntervalMs: o.queueSampleMs ?? 1000,
      samples: queues.samples,
      sampleErrors: queues.errors,
      maxMessages: queues.maxMessages,
      maxReady: queues.maxReady,
    },
    perChannel,
    spatialPlan: { query: FANOUT_SELECTION, chunkSize: o.chunkSize, text: db.plan },
    method: {
      minimum:
        "smallest t with Σ_c min(N_c, min_b(burst_b + rate_b·t)) ≥ ⌈q·N⌉ over channels c and their buckets b (worker quota, provider quota); for q = 1: max_c max_b (N_c − burst_b) / rate_b",
      quantile:
        "p_q = ⌈q·N⌉-th smallest (ledger acceptedAt − POST time) over the N eligible delivery keys; null if fewer were accepted",
      overhead: "p95 − minimum(q = 0.95); ratio p95 / minimum(q = 0.95)",
      clock:
        "POST time is this process's clock just before the request; acceptedAt is each provider's clock. Same host locally; on AWS, clocks synced by the Amazon Time Sync Service. postRoundTripMs bounds the POST-side uncertainty; dbCreatedMinusPostMs compares with the database clock.",
      acceptance:
        "ledger acceptance of this alert's delivery keys, counted from the providers' ledgers, not from the database",
      retries: "provider attempts on this alert's keys minus distinct keys attempted",
      queueDepth: "messages (ready + unacked) per queue; one message is one batch of deliveries",
      plan: "EXPLAIN (ANALYZE, BUFFERS) of the first fan-out chunk's selection after the run (warm cache), area bound as a parameter like in fanout_chunk",
    },
  };
}

function options(): { bench: BenchOptions; out: string } {
  const { values } = parseArgs({
    options: {
      "api-url": { type: "string" },
      "db-url": { type: "string" },
      "rabbit-mgmt-url": { type: "string" },
      quotas: { type: "string" },
      residents: { type: "string" },
      "resident-seed": { type: "string" },
      channels: { type: "string" },
      "chunk-size": { type: "string" },
      "timeout-s": { type: "string" },
      "receipt-wait-s": { type: "string" },
      label: { type: "string" },
      environment: { type: "string" },
      out: { type: "string" },
    },
  });
  const env = process.env;
  const pick = (flag: string | undefined, ...names: string[]) =>
    flag ?? names.map((n) => env[n]).find((v) => v !== undefined && v !== "");
  const num = (v: string | undefined, fallback: number) => {
    const n = v === undefined ? fallback : Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`not a non-negative number: ${v}`);
    return n;
  };
  const apiUrl = pick(values["api-url"], "BENCH_API_URL", "API_INTERNAL_URL");
  if (!apiUrl) throw new Error("--api-url (or BENCH_API_URL, API_INTERNAL_URL) is required");
  const quotas = pick(values.quotas, "BENCH_QUOTAS");
  if (!quotas) throw new Error("--quotas (or BENCH_QUOTAS) is required, e.g. sms=350/35");
  const channels = (pick(values.channels, "BENCH_CHANNELS") ?? "sms,email,push")
    .split(",")
    .map((c) => Channel.parse(c.trim()));
  const mgmt = pick(values["rabbit-mgmt-url"], "BENCH_RABBIT_MGMT_URL");
  let rabbitMgmt: BenchOptions["rabbitMgmt"];
  if (mgmt) {
    const u = new URL(mgmt);
    const username = decodeURIComponent(u.username) || env["RABBITMQ_USERNAME"] || "";
    const password = decodeURIComponent(u.password) || env["RABBITMQ_PASSWORD"] || "";
    u.username = "";
    u.password = "";
    rabbitMgmt = { url: u.toString(), username, password };
  }
  const envJson = pick(values.environment, "BENCH_ENVIRONMENT");
  let amqp: string | undefined;
  try {
    amqp = rabbitMgmt ? undefined : amqpUrl();
  } catch {
    amqp = undefined; // no broker settings: queue depth is not sampled
  }
  const bench: BenchOptions = {
    apiUrl: apiUrl.replace(/\/$/, ""),
    dbUrl: pick(values["db-url"], "BENCH_DATABASE_URL") ?? databaseUrl(),
    providers: Object.fromEntries(channels.map((ch) => [ch, providerUrl(ch).replace(/\/$/, "")])),
    ...(rabbitMgmt ? { rabbitMgmt } : {}),
    ...(amqp ? { amqpUrl: amqp } : {}),
    quotas: parseQuotas(quotas),
    residents: num(pick(values.residents, "BENCH_RESIDENTS"), 0),
    residentSeed: num(pick(values["resident-seed"], "BENCH_RESIDENT_SEED"), DEFAULT_RESIDENT_SEED),
    channels,
    chunkSize: num(pick(values["chunk-size"], "FANOUT_CHUNK_SIZE"), 1000),
    timeoutMs: num(pick(values["timeout-s"], "BENCH_TIMEOUT_S"), 900) * 1000,
    receiptWaitMs: num(pick(values["receipt-wait-s"], "BENCH_RECEIPT_WAIT_S"), 60) * 1000,
    label: pick(values.label, "BENCH_LABEL") ?? "unlabelled",
    environment: envJson === undefined ? null : (JSON.parse(envJson) as unknown),
  };
  return { bench, out: resolve(pick(values.out, "BENCH_OUT") ?? ".") };
}

if (import.meta.main) {
  const log = (msg: string, fields: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ at: new Date().toISOString(), role: "bench", msg, ...fields }));
  try {
    const { bench, out } = options();
    const result = await runBench({ ...bench, log });
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "bench-result.json"), `${JSON.stringify(result, null, 2)}\n`);
    const md = renderMarkdown(result);
    writeFileSync(join(out, "bench-result.md"), md);
    console.log(md);
    // One line with the whole result: on ECS the task's file system is gone after exit, so the
    // result is read back from the log stream.
    log("bench result", { result });
  } catch (e) {
    log("bench failed", { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
    process.exitCode = 1;
  }
}
