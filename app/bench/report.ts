// The benchmark result (bench-result.json) and its short markdown table. Pure: no I/O.
import type { Bucket } from "./method.ts";

export type ProviderConfig = {
  mode: string;
  ratePerSecond: number;
  burst: number;
  latencyMs: { min: number; max: number };
  failBeforeAccept: number;
  failAfterAccept: number;
  hangAfterAccept: number;
  noReceipt: number;
};

export type ChannelResult = {
  mode: string;
  eligible: number;
  deliveries: number;
  ledgerAttempts: number;
  ledgerAcceptances: number;
  distinctAcceptances: number;
  duplicateAcceptances: number;
  dbAccepted: number;
  unknown: number;
  terminalReceipts: number;
  minimumSeconds: number;
};

export type BenchResult = {
  schema: "alert-fanout/bench-result@1";
  label: string;
  startedAt: string;
  alertId: string;
  environment: unknown;
  driver: { node: string; platform: string; cpus: number };
  config: {
    channels: string[];
    workerQuotas: Record<string, Bucket>;
    providers: Record<string, ProviderConfig>;
  };
  counts: {
    residentsInTable: number;
    residentsSeeded: number;
    residentsSelected: number;
    eligibleDeliveryKeys: number;
    deliveries: number;
    deliveriesMatchSelection: boolean;
    attemptStates: Record<string, number>;
  };
  acceptances: {
    ledgerTotal: number;
    distinct: number;
    duplicates: number;
    duplicatesKeyed: number;
    duplicatesUnkeyed: number;
    duplicatedKeys: string[];
    dbAccepted: number;
    /** DB `accepted` rows with no ledger acceptance of the same key, channel and providerMessageId. */
    dbAcceptedNotInLedger: number;
    /** Ledger acceptances whose delivery is not `accepted` or `unknown` in the DB. */
    ledgerAcceptedButNotInDb: number;
  };
  unknown: { count: number; denominator: number; ratio: number };
  receipts: { terminalInDb: number; terminalInLedgers: number; pendingAtEnd: number };
  attempts: {
    ledgerAttempts: number;
    byResult: Record<string, number>;
    /** Provider attempts beyond the first per delivery key. */
    retries: number;
    /** Σ (attempt_no − 1) over the deliveries: attempts the DB numbered beyond the first. */
    dbAttemptNumbersBeyondFirst: number;
  };
  timing: {
    postRoundTripMs: number;
    dbCreatedMinusPostMs: number;
    negativeLatencies: number;
    p50Seconds: number | null;
    p95Seconds: number | null;
    p99Seconds: number | null;
    p100Seconds: number | null;
    minimumP95Seconds: number;
    minimumAllSeconds: number;
    overheadP95Seconds: number | null;
    overheadP95Ratio: number | null;
    overheadAllSeconds: number | null;
    doneAfterSeconds: number;
  };
  queues: {
    source: string;
    sampleIntervalMs: number;
    samples: number;
    sampleErrors: number;
    maxMessages: Record<string, number>;
    maxReady: Record<string, number>;
  };
  perChannel: Record<string, ChannelResult>;
  spatialPlan: { query: string; chunkSize: number; text: string };
  method: Record<string, string>;
};

const s = (v: number | null, unit = " s") => (v === null ? "n/a" : `${v}${unit}`);

export function renderMarkdown(r: BenchResult): string {
  const t = r.timing;
  const quotas = Object.entries(r.config.workerQuotas)
    .map(([c, b]) => `${c} ${b.ratePerSecond}/s (burst ${b.burst})`)
    .join(", ");
  const latency = Object.entries(r.config.providers)
    .map(([c, p]) => `${c} ${p.latencyMs.min}–${p.latencyMs.max} ms`)
    .join(", ");
  const depth = Object.entries(r.queues.maxMessages)
    .map(([q, n]) => `${q} ${n}`)
    .join(", ");
  const rows: [string, string][] = [
    ["Residents selected", `${r.counts.residentsSelected} of ${r.counts.residentsInTable}`],
    ["Eligible delivery keys", String(r.counts.eligibleDeliveryKeys)],
    [
      "Deliveries created (= selection)",
      `${r.counts.deliveries} (${r.counts.deliveriesMatchSelection ? "yes" : "NO"})`,
    ],
    ["Provider attempts (ledgers)", String(r.attempts.ledgerAttempts)],
    ["Retries (attempts beyond the first per key)", String(r.attempts.retries)],
    ["Distinct provider acceptances (ledgers)", String(r.acceptances.distinct)],
    [
      "Duplicate acceptances (keyed / unkeyed)",
      `${r.acceptances.duplicatesKeyed} / ${r.acceptances.duplicatesUnkeyed}`,
    ],
    ["DB accepted not in a ledger", String(r.acceptances.dbAcceptedNotInLedger)],
    [
      "Terminal receipts in DB (ledger expects)",
      `${r.receipts.terminalInDb} (${r.receipts.terminalInLedgers})`,
    ],
    ["Unknown", `${r.unknown.count} / ${r.unknown.denominator}`],
    ["Worker quotas", quotas],
    ["Injected provider latency", latency],
    ["Theoretical minimum, 95% / 100%", `${s(t.minimumP95Seconds)} / ${s(t.minimumAllSeconds)}`],
    [
      "p50 / p95 / p99 / 100% (POST to acceptance)",
      `${s(t.p50Seconds)} / ${s(t.p95Seconds)} / ${s(t.p99Seconds)} / ${s(t.p100Seconds)}`,
    ],
    [
      "Overhead p95 − minimum (ratio)",
      `${s(t.overheadP95Seconds)} (${s(t.overheadP95Ratio, "×")})`,
    ],
    ["Max queue depth (messages = batches)", depth || "not sampled"],
  ];
  return [
    `### Benchmark: ${r.label}`,
    "",
    "| Measure | Value |",
    "| --- | --- |",
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    "",
  ].join("\n");
}
