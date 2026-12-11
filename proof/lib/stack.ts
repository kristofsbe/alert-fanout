// Shared setup and readouts for scenarios that run the real entry points on the local stack:
// compose services + migrated database, fake providers, role processes, the delivery rows, the
// providers' ledgers and the oracle checks from docs/fake-provider-contract.md.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createDb, type Db } from "../../adapters/db/client.ts";
import { migrate } from "../../adapters/db/migrate.ts";
import {
  AlertProgress,
  CreateAlertAccepted,
  UnreachablePage,
  type Channel,
  type ProgressCounts,
} from "../../contracts/alerts.ts";
import {
  Ledger,
  type ChaosConfig,
  type ControlRequest,
  type LedgerAcceptance,
  type ProviderMode,
} from "../../contracts/fake-provider.ts";
import { composeUp } from "./compose.ts";
import { startNode, waitForHttp, type Started } from "./process.ts";
import type { ScenarioContext } from "./scenario.ts";

export const APP_PASSWORD = "local-only";

export const entry = (role: string) => resolve(import.meta.dirname, `../../app/${role}/main.ts`);
export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** No chaos at all: every send is accepted at once; receipts follow quickly, one copy each. */
export const CALM: ChaosConfig = {
  ratePerSecond: 10_000,
  burst: 10_000,
  latencyMs: { min: 0, max: 2 },
  failBeforeAccept: 0,
  failAfterAccept: 0,
  hangAfterAccept: 0,
  hangMs: 0,
  terminalFailed: 0.1,
  noReceipt: 0,
  duplicateReceipt: 0,
  reorderReceipts: 0,
  receiptDelayMs: { min: 0, max: 20 },
};

/** The process's log so far ("" until the file exists). */
const readLog = (p: Started) => (existsSync(p.logPath) ? readFileSync(p.logPath, "utf8") : "");

export async function waitForLog(p: Started, pattern: RegExp, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pattern.test(readLog(p))) return;
    if (p.child.exitCode !== null) throw new Error(`${p.logPath}: exited ${p.child.exitCode}`);
    await pause(100);
  }
  throw new Error(`${p.logPath}: no ${String(pattern)} within ${timeoutMs} ms`);
}

/** Parsed JSON log lines of a role process. */
export function logLines(p: Started): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of readLog(p).split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // a partial last line
    }
  }
  return out;
}

/** Resolves with the signal once the process is gone (null if it exited normally). */
export async function waitForExit(p: Started, timeoutMs: number): Promise<NodeJS.Signals | null> {
  const deadline = Date.now() + timeoutMs;
  while (p.child.exitCode === null && p.child.signalCode === null) {
    if (Date.now() > deadline) throw new Error(`${p.logPath}: still running after ${timeoutMs} ms`);
    await pause(50);
  }
  return p.child.signalCode;
}

export type Stack = {
  owner: Db;
  /** Environment every role needs (database as af_app, broker, Valkey). */
  env: Record<string, string>;
  amqpUrl: string;
};

/** Postgres, RabbitMQ and Valkey under the scenario's project; migrated; channel modes set. */
export async function startStack(
  ctx: ScenarioContext,
  modes: Partial<Record<Channel, ProviderMode>>,
): Promise<Stack> {
  const stack = await composeUp(ctx, ["postgres", "rabbitmq", "valkey"]);
  const ownerUrl = stack.postgresUrl ?? "";
  const owner = createDb(ownerUrl, { max: 4 });
  ctx.onCleanup(() => owner.end());
  await migrate(owner, { appPassword: APP_PASSWORD });
  // The delivery mode is configuration that must match each provider (channel_settings; frozen
  // onto each alert). The migration defaults every channel to keyed.
  for (const [ch, mode] of Object.entries(modes)) {
    await owner`update channel_settings set mode = ${mode}::delivery_mode where channel = ${ch}::channel`;
  }
  const pg = new URL(ownerUrl);
  const amqp = new URL(stack.amqpUrl ?? "");
  return {
    owner,
    amqpUrl: stack.amqpUrl ?? "",
    env: {
      PGHOST: pg.hostname,
      PGPORT: pg.port,
      PGDATABASE: "alert_fanout",
      PGUSER: "af_app",
      PGPASSWORD: APP_PASSWORD,
      RABBITMQ_ENDPOINT: `amqp://${amqp.host}`,
      RABBITMQ_USERNAME: "af",
      RABBITMQ_PASSWORD: "local-only",
      VALKEY_URL: stack.valkeyUrl ?? "",
      SHUTDOWN_GRACE_MS: "15000",
    },
  };
}

/** `count` residents on a grid inside SQUARE_AREA, each preferring `channels`. */
export async function insertGridResidents(
  owner: Db,
  count: number,
  channels: Channel[],
): Promise<void> {
  await owner`
    insert into residents (address, location, phone, email, push_token, channels)
    select 'Street ' || g || ' nr 1',
           ST_SetSRID(ST_MakePoint(4.01 + (g % 50) * 0.001, 51.01 + (g / 50) * 0.001), 4326),
           '+999' || lpad(g::text, 9, '0'), 'resident-' || g || '@example.test', 'push-' || g,
           ${channels}::channel[]
      from generate_series(1, ${count}) g`;
}

/** Square 4.0..4.1 x 51.0..51.1, around insertGridResidents. */
export const SQUARE_AREA = {
  type: "Polygon" as const,
  coordinates: [
    [
      [4.0, 51.0],
      [4.1, 51.0],
      [4.1, 51.1],
      [4.0, 51.1],
      [4.0, 51.0],
    ],
  ],
};

export type ProviderProc = { base: string; proc: Started; channel: Channel; mode: ProviderMode };

export async function startProvider(
  ctx: ScenarioContext,
  o: {
    channel: Channel;
    mode: ProviderMode;
    seed: number;
    receiptUrl: string;
    chaos: Partial<ChaosConfig>;
  },
): Promise<ProviderProc> {
  const port = await ctx.freePort();
  const proc = startNode(ctx, `fake-${o.channel}`, entry("fake-provider"), {
    PORT: String(port),
    CHANNEL: o.channel,
    MODE: o.mode,
    SEED: String(o.seed),
    RECEIPT_URL: o.receiptUrl,
    CHAOS_JSON: JSON.stringify(o.chaos),
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForHttp(`${base}/v1/health`);
  return { base, proc, channel: o.channel, mode: o.mode };
}

export async function readLedger(base: string): Promise<Ledger> {
  return Ledger.parse(await (await fetch(`${base}/v1/ledger`)).json());
}

export async function controlProvider(base: string, body: ControlRequest): Promise<void> {
  const res = await fetch(`${base}/v1/_control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`control ${res.status}: ${await res.text()}`);
}

export async function readProgress(apiBase: string, alertId: string): Promise<AlertProgress> {
  return AlertProgress.parse(await (await fetch(`${apiBase}/alerts/${alertId}/progress`)).json());
}

export type DeliveryRow = {
  id: number;
  delivery_key: string;
  channel: Channel;
  resident_id: number;
  batch_id: number;
  attempt_state: "queued" | "sending" | "accepted" | "failed" | "unknown";
  attempt_no: number;
  attempt_uncertain: boolean;
  provider_message_id: string | null;
  outcome_state: "sent" | "delivered" | "failed" | null;
};

export async function readDeliveries(owner: Db, alertId: string): Promise<DeliveryRow[]> {
  const rows = await owner<DeliveryRow[]>`
    select id::int8 as id, delivery_key, channel::text as channel, resident_id::int8 as resident_id,
           batch_id::int8 as batch_id, attempt_state::text as attempt_state, attempt_no,
           attempt_uncertain, provider_message_id, outcome_state::text as outcome_state
      from deliveries where alert_id = ${alertId} order by id`;
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    resident_id: Number(r.resident_id),
    batch_id: Number(r.batch_id),
  }));
}

export function recount(
  rows: readonly Pick<DeliveryRow, "attempt_state" | "outcome_state">[],
): ProgressCounts {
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

/** Counts per key, keys sorted (so two results compare with sameJson). */
export const countBy = <T>(items: readonly T[], f: (t: T) => string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const i of items) out[f(i)] = (out[f(i)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
};

export const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Receipt copies in receipts_log per channel (first copy + redeliveries). */
export async function receiptCopies(owner: Db): Promise<Partial<Record<Channel, number>>> {
  const rows = await owner<{ channel: Channel; copies: number }[]>`
    select channel::text as channel, sum(1 + duplicate_count)::int8 as copies
      from receipts_log group by channel`;
  return Object.fromEntries(rows.map((r) => [r.channel, Number(r.copies)]));
}

export const emitted = (l: Ledger) =>
  l.acceptances.reduce((n, a) => n + a.receiptsEmitted.length, 0);

/** Waits until `done` returns true (polled), or the timeout passes. */
export async function until(
  ctx: ScenarioContext,
  name: string,
  timeoutMs: number,
  done: () => Promise<boolean>,
): Promise<boolean> {
  return ctx.time(name, async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await done()) return true;
      await pause(300);
    }
    return false;
  });
}

/** Starts a role process with the given environment and waits for its "started" log line. */
export async function startRole(
  ctx: ScenarioContext,
  name: string,
  role: string,
  env: Record<string, string>,
  waitStarted = true,
): Promise<Started> {
  const p = startNode(ctx, name, entry(role), env);
  if (waitStarted) await waitForLog(p, /"msg":"[\w ]*started"/);
  return p;
}

export async function startApi(ctx: ScenarioContext, stack: Stack) {
  const port = await ctx.freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = startNode(ctx, "api", entry("api"), {
    ...stack.env,
    PORT: String(port),
    PROGRESS_INTERVAL_MS: "200",
  });
  await waitForHttp(`${base}/health`, 30_000);
  return { base, proc };
}

/** POST /alerts over SQUARE_AREA; returns the alert id. */
export async function postAlert(apiBase: string, channels: Channel[]): Promise<string> {
  const res = await fetch(`${apiBase}/alerts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      area: SQUARE_AREA,
      message: { title: "Test alert", body: "Synthetic test message. Shelter in place." },
      channels,
    }),
  });
  if (res.status !== 202) throw new Error(`POST /alerts ${res.status}`);
  return CreateAlertAccepted.parse(await res.json()).alertId;
}

/** Every page of GET /alerts/:id/unreachable. */
export async function listUnreachable(
  apiBase: string,
  alertId: string,
): Promise<UnreachablePage["items"]> {
  const items: UnreachablePage["items"] = [];
  let after = 0;
  for (let page = 0; page < 1000; page++) {
    const res = await fetch(`${apiBase}/alerts/${alertId}/unreachable?after=${after}&limit=25`);
    const body = UnreachablePage.parse(await res.json());
    items.push(...body.items);
    if (body.nextAfter === null) break;
    after = body.nextAfter;
  }
  return items;
}

export function acceptancesByKey(ledgers: Ledger[]): Map<string, LedgerAcceptance[]> {
  const m = new Map<string, LedgerAcceptance[]>();
  for (const l of ledgers) {
    for (const a of l.acceptances) m.set(a.idempotencyKey, [...(m.get(a.idempotencyKey) ?? []), a]);
  }
  return m;
}

/**
 * The oracle checks every scenario makes (docs/fake-provider-contract.md): at most one acceptance
 * per key (both modes: unkeyed must never resend an uncertain send), every DB `accepted` matches a
 * ledger acceptance (key, channel, providerMessageId), every acceptance is `accepted` or `unknown`
 * in the DB, and, when `flushed`, every outcome equals the ledger's terminalStatus.
 */
export function assertOracle(
  ctx: ScenarioContext,
  label: string,
  rows: DeliveryRow[],
  ledgers: Ledger[],
  flushed: boolean,
): void {
  const byKey = new Map(rows.map((r) => [r.delivery_key, r]));
  const acc = acceptancesByKey(ledgers);
  const all = ledgers.flatMap((l) => l.acceptances).filter((a) => byKey.has(a.idempotencyKey));
  const attempted = new Set(ledgers.flatMap((l) => l.attempts.map((a) => a.idempotencyKey)));
  ctx.assert(
    `${label}: the providers saw every delivery key`,
    rows.length > 0 && rows.every((r) => attempted.has(r.delivery_key)),
    { deliveries: rows.length },
  );
  const dup = [...acc.entries()].filter(([k, l]) => byKey.has(k) && l.length !== 1);
  ctx.assert(
    `${label}: at most one ledger acceptance per delivery key`,
    all.length > 0 && dup.length === 0,
    { acceptances: all.length, duplicated: dup.slice(0, 5).map(([k, l]) => [k, l.length]) },
  );
  const accepted = rows.filter((r) => r.attempt_state === "accepted");
  const mismatched = accepted.filter((r) => {
    const a = acc.get(r.delivery_key)?.[0];
    return (
      a === undefined || a.providerMessageId !== r.provider_message_id || a.channel !== r.channel
    );
  });
  ctx.assert(
    `${label}: every accepted delivery has a ledger acceptance with the same key, channel and providerMessageId`,
    mismatched.length === 0,
    { accepted: accepted.length, mismatched: mismatched.slice(0, 5) },
  );
  const bad = all.filter((a) => {
    const r = byKey.get(a.idempotencyKey);
    return r?.attempt_state !== "accepted" && r?.attempt_state !== "unknown";
  });
  ctx.assert(
    `${label}: every ledger acceptance is accepted or unknown in the database (never failed, queued, sending)`,
    bad.length === 0,
    {
      bad: bad
        .slice(0, 5)
        .map((a) => [a.idempotencyKey, byKey.get(a.idempotencyKey)?.attempt_state]),
    },
  );
  if (flushed) {
    const wrong = rows.filter(
      (r) => (acc.get(r.delivery_key)?.[0]?.terminalStatus ?? null) !== r.outcome_state,
    );
    ctx.assert(`${label}: every outcome equals the ledger's terminalStatus`, wrong.length === 0, {
      mismatched: wrong.slice(0, 5),
    });
  }
}
