// Typed wrappers for the SQL functions in adapters/db/migrations. The rules live in SQL; this
// file only names parameters and maps rows.
import type { Channel, CreateAlertRequest } from "../../contracts/alerts.ts";
import type { ProviderMode, Receipt } from "../../contracts/fake-provider.ts";
import type { Queryable } from "./client.ts";

export type AttemptState = "queued" | "sending" | "accepted" | "failed" | "unknown";
export type OutcomeState = "sent" | "delivered" | "failed";
export type ReceiptResult = "applied" | "duplicate" | "stale" | "contradictory" | "orphan";

/** SQLSTATE raised by fanout_chunk when the caller does not hold the job's lease. */
export const FANOUT_LEASE_LOST = "AF001";

export type AttemptResult = {
  /** The row changed: as requested, or coerced (then `reason` says why). */
  applied: boolean;
  /** Attempt state after the call. */
  state: AttemptState;
  attemptNo: number;
  /**
   * null: applied as requested. Rejected: stale_attempt | future_attempt | not_claimable |
   * repeat | invalid_transition. Coerced: unkeyed_no_resend | attempts_exhausted |
   * uncertain_not_failed | outcome_exists.
   */
  reason: string | null;
};

export type FanoutResult = {
  inserted: number;
  batches: number;
  cursorResidentId: number;
  done: boolean;
};

export type Batch = {
  id: number;
  alertId: string;
  channel: Channel;
  deliveryCount: number;
  origin: "fanout" | "reaper";
  leaseOwner: string | null;
  leaseUntil: Date | null;
  publishedAt: Date | null;
};

export type ClaimedDelivery = {
  deliveryId: number;
  attemptNo: number;
  deliveryKey: string;
  channel: Channel;
  mode: ProviderMode;
  residentId: number;
  recipient: string;
  title: string;
  body: string;
};

export type ReapResult = {
  deliveryId: number;
  fromAttemptNo: number;
  state: AttemptState;
  attemptNo: number;
  batchId: number;
};

export type Counts = {
  total: number;
  queued: number;
  sending: number;
  accepted: number;
  failed: number;
  unknown: number;
  outcomeSent: number;
  outcomeDelivered: number;
  outcomeFailed: number;
};

export type Progress = {
  alertId: string;
  fanoutDone: boolean;
  channels: ({ channel: Channel } & Counts)[];
  totals: Counts;
};

export type Delivery = {
  id: number;
  alertId: string;
  residentId: number;
  channel: Channel;
  deliveryKey: string;
  batchId: number;
  attemptState: AttemptState;
  attemptNo: number;
  attemptLeaseUntil: Date | null;
  attemptUncertain: boolean;
  providerMessageId: string | null;
  outcomeState: OutcomeState | null;
  outcomeSequence: number | null;
};

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isSafeInteger(n)) throw new RangeError(`not a safe integer: ${String(v)}`);
  return n;
}

function one<T>(rows: readonly T[], what: string): T {
  const row = rows[0];
  if (row === undefined) throw new Error(`${what} returned no row`);
  return row;
}

type AttemptRow = {
  applied: boolean;
  state: AttemptState;
  attempt_no: number;
  reason: string | null;
};
const toAttempt = (r: AttemptRow): AttemptResult => ({
  applied: r.applied,
  state: r.state,
  attemptNo: num(r.attempt_no),
  reason: r.reason,
});

export type CreateAlertOptions = {
  /** Per channel; defaults come from channel_settings. */
  modes?: Partial<Record<Channel, ProviderMode>>;
  maxAttempts?: Partial<Record<Channel, number>>;
  /** W3C traceparent of the creating request (app/telemetry.ts); stored on the alert. */
  traceParent?: string | undefined;
};

/** Inserts the alert (area frozen as MultiPolygon), its channels and its fan-out job atomically. */
export async function createAlert(
  sql: Queryable,
  input: CreateAlertRequest,
  options: CreateAlertOptions = {},
): Promise<string> {
  const rows = await sql<{ id: string }[]>`
    with a as (
      insert into alerts (area, title, body, channels, trace_parent)
      values (
        ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(input.area)}::text), 4326)),
        ${input.message.title}, ${input.message.body}, ${input.channels}::channel[],
        ${options.traceParent ?? null})
      returning id, channels
    ), ac as (
      insert into alert_channels (alert_id, channel, mode, max_attempts)
      select a.id, c.ch,
             coalesce((${JSON.stringify(options.modes ?? {})}::text::jsonb ->> c.ch::text)::delivery_mode, s.mode),
             coalesce((${JSON.stringify(options.maxAttempts ?? {})}::text::jsonb ->> c.ch::text)::smallint, s.max_attempts)
        from a cross join unnest(a.channels) as c(ch)
        join channel_settings s on s.channel = c.ch
    ), j as (
      insert into fanout_jobs (alert_id) select a.id from a
    )
    select id from a`;
  return one(rows, "createAlert").id;
}

/** The alert's stored traceparent; null when it was created without tracing (or is missing). */
export async function alertTraceParent(sql: Queryable, alertId: string): Promise<string | null> {
  const rows = await sql<{ trace_parent: string | null }[]>`
    select trace_parent from alerts where id = ${alertId}`;
  return rows[0]?.trace_parent ?? null;
}

export async function claimFanoutJobs(
  sql: Queryable,
  p: { owner: string; limit: number; leaseUntil: Date; now?: Date },
): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    select f as id from claim_fanout_jobs(${p.owner}, ${p.limit}, ${p.leaseUntil}, ${p.now ?? new Date()}) f`;
  return rows.map((r) => r.id);
}

export async function fanoutChunk(
  sql: Queryable,
  p: { alertId: string; chunkSize: number; batchSize: number; owner?: string },
): Promise<FanoutResult> {
  const rows = await sql<
    { inserted: number; batches: number; cursor_resident_id: number; done: boolean }[]
  >`select * from fanout_chunk(${p.alertId}, ${p.chunkSize}, ${p.batchSize}, ${p.owner ?? null})`;
  const r = one(rows, "fanout_chunk");
  return {
    inserted: num(r.inserted),
    batches: num(r.batches),
    cursorResidentId: num(r.cursor_resident_id),
    done: r.done,
  };
}

type BatchRow = {
  id: number;
  alert_id: string;
  channel: Channel;
  delivery_count: number;
  origin: "fanout" | "reaper";
  lease_owner: string | null;
  lease_until: Date | null;
  published_at: Date | null;
};
const toBatch = (r: BatchRow): Batch => ({
  id: num(r.id),
  alertId: r.alert_id,
  channel: r.channel,
  deliveryCount: num(r.delivery_count),
  origin: r.origin,
  leaseOwner: r.lease_owner,
  leaseUntil: r.lease_until,
  publishedAt: r.published_at,
});

export async function claimBatches(
  sql: Queryable,
  p: { owner: string; limit: number; leaseUntil: Date; now?: Date },
): Promise<Batch[]> {
  const rows = await sql<BatchRow[]>`
    select id, alert_id, channel, delivery_count, origin, lease_owner, lease_until, published_at
      from claim_batches(${p.owner}, ${p.limit}, ${p.leaseUntil}, ${p.now ?? new Date()})
     order by id`;
  return rows.map(toBatch);
}

export async function markBatchPublished(
  sql: Queryable,
  p: { batchId: number; owner: string },
): Promise<boolean> {
  const rows = await sql<{ ok: boolean }[]>`
    select mark_batch_published(${p.batchId}, ${p.owner}) as ok`;
  return one(rows, "mark_batch_published").ok;
}

export async function claimDelivery(
  sql: Queryable,
  p: { deliveryId: number; leaseUntil: Date; worker?: string },
): Promise<AttemptResult> {
  const rows = await sql<AttemptRow[]>`
    select * from claim_delivery(${p.deliveryId}, ${p.leaseUntil}, ${p.worker ?? null})`;
  return toAttempt(one(rows, "claim_delivery"));
}

type ClaimedRow = {
  delivery_id: number;
  attempt_no: number;
  delivery_key: string;
  channel: Channel;
  mode: ProviderMode;
  resident_id: number;
  recipient: string;
  title: string;
  body: string;
};
const toClaimed = (r: ClaimedRow): ClaimedDelivery => ({
  deliveryId: num(r.delivery_id),
  attemptNo: num(r.attempt_no),
  deliveryKey: r.delivery_key,
  channel: r.channel,
  mode: r.mode,
  residentId: num(r.resident_id),
  recipient: r.recipient,
  title: r.title,
  body: r.body,
});

/** Claims one queued delivery just before it is sent; undefined if it is not claimable. */
export async function claimDeliveryForSend(
  sql: Queryable,
  p: { deliveryId: number; leaseUntil: Date; worker?: string },
): Promise<ClaimedDelivery | undefined> {
  const rows = await sql<ClaimedRow[]>`
    select * from claim_delivery_for_send(${p.deliveryId}, ${p.leaseUntil}, ${p.worker ?? null})`;
  return rows[0] === undefined ? undefined : toClaimed(rows[0]);
}

/** Ids of a batch's deliveries that are queued now, in id order (no lock, no claim). */
export async function queuedDeliveryIds(sql: Queryable, batchId: number): Promise<number[]> {
  const rows = await sql<{ id: number }[]>`
    select id from deliveries where batch_id = ${batchId} and attempt_state = 'queued' order by id`;
  return rows.map((r) => num(r.id));
}

/** The mode frozen on the alert for this channel; undefined if the alert has no such channel. */
export async function alertChannelMode(
  sql: Queryable,
  alertId: string,
  channel: Channel,
): Promise<ProviderMode | undefined> {
  const rows = await sql<{ mode: ProviderMode }[]>`
    select mode::text as mode from alert_channels
     where alert_id = ${alertId} and channel = ${channel}::channel`;
  return rows[0]?.mode;
}

/** The configured mode for new alerts on this channel (channel_settings). */
export async function channelSettingsMode(
  sql: Queryable,
  channel: Channel,
): Promise<ProviderMode | undefined> {
  const rows = await sql<{ mode: ProviderMode }[]>`
    select mode::text as mode from channel_settings where channel = ${channel}::channel`;
  return rows[0]?.mode;
}

export async function claimBatchDeliveries(
  sql: Queryable,
  p: { batchId: number; leaseUntil: Date; worker?: string },
): Promise<ClaimedDelivery[]> {
  const rows = await sql<ClaimedRow[]>`
    select * from claim_batch_deliveries(${p.batchId}, ${p.leaseUntil}, ${p.worker ?? null})`;
  return rows.map(toClaimed);
}

export type RecordAttempt = {
  deliveryId: number;
  /** The attempt the caller holds (compare-and-set). */
  attemptNo: number;
  /** `queued` asks for queued(attemptNo + 1); `sending` is a claim and needs `leaseUntil`. */
  toState: AttemptState;
  providerMessageId?: string;
  leaseUntil?: Date;
  /** The provider may have accepted (500, timeout, reset). */
  ambiguous?: boolean;
  worker?: string;
  detail?: string;
};

export async function recordAttempt(sql: Queryable, p: RecordAttempt): Promise<AttemptResult> {
  const rows = await sql<AttemptRow[]>`
    select * from record_attempt(
      ${p.deliveryId}, ${p.attemptNo}, ${p.toState}::attempt_state,
      ${p.providerMessageId ?? null}, ${p.leaseUntil ?? null}, ${p.ambiguous ?? false},
      ${p.worker ?? null}, ${p.detail ?? null})`;
  return toAttempt(one(rows, "record_attempt"));
}

export async function applyReceipt(sql: Queryable, r: Receipt): Promise<ReceiptResult> {
  const rows = await sql<{ result: ReceiptResult }[]>`
    select apply_receipt(
      ${r.receiptId}, ${r.providerMessageId}, ${r.clientReference}, ${r.channel}::channel,
      ${r.status}::outcome_state, ${r.sequence}, ${r.occurredAt}::timestamptz) as result`;
  return one(rows, "apply_receipt").result;
}

export async function reapExpiredLeases(
  sql: Queryable,
  p: { now?: Date; limit?: number; batchSize?: number } = {},
): Promise<ReapResult[]> {
  const rows = await sql<
    {
      delivery_id: number;
      from_attempt_no: number;
      state: AttemptState;
      attempt_no: number;
      batch_id: number;
    }[]
  >`select * from reap_expired_leases(${p.now ?? new Date()}, ${p.limit ?? 1000}, ${p.batchSize ?? 500})`;
  return rows.map((r) => ({
    deliveryId: num(r.delivery_id),
    fromAttemptNo: num(r.from_attempt_no),
    state: r.state,
    attemptNo: num(r.attempt_no),
    batchId: num(r.batch_id),
  }));
}

const emptyCounts = (): Counts => ({
  total: 0,
  queued: 0,
  sending: 0,
  accepted: 0,
  failed: 0,
  unknown: 0,
  outcomeSent: 0,
  outcomeDelivered: 0,
  outcomeFailed: 0,
});

/** Sums the counter shards per channel. */
export async function readProgress(sql: Queryable, alertId: string): Promise<Progress> {
  const [job] = await sql<{ done: boolean }[]>`
    select done from fanout_jobs where alert_id = ${alertId}`;
  const rows = await sql<({ channel: Channel } & Record<string, number>)[]>`
    select channel,
           sum(total)::int8 as total, sum(queued)::int8 as queued, sum(sending)::int8 as sending,
           sum(accepted)::int8 as accepted, sum(failed)::int8 as failed,
           sum(unknown)::int8 as unknown, sum(outcome_sent)::int8 as outcome_sent,
           sum(outcome_delivered)::int8 as outcome_delivered,
           sum(outcome_failed)::int8 as outcome_failed
      from progress_counters
     where alert_id = ${alertId}
     group by channel
     order by channel`;
  const totals = emptyCounts();
  const channels = rows.map((r) => {
    const c: Counts = {
      total: num(r["total"]),
      queued: num(r["queued"]),
      sending: num(r["sending"]),
      accepted: num(r["accepted"]),
      failed: num(r["failed"]),
      unknown: num(r["unknown"]),
      outcomeSent: num(r["outcome_sent"]),
      outcomeDelivered: num(r["outcome_delivered"]),
      outcomeFailed: num(r["outcome_failed"]),
    };
    for (const k of Object.keys(c) as (keyof Counts)[]) totals[k] += c[k];
    return { channel: r.channel, ...c };
  });
  return { alertId, fanoutDone: job?.done ?? false, channels, totals };
}

export async function readDelivery(sql: Queryable, id: number): Promise<Delivery | undefined> {
  const rows = await sql<
    {
      id: number;
      alert_id: string;
      resident_id: number;
      channel: Channel;
      delivery_key: string;
      batch_id: number;
      attempt_state: AttemptState;
      attempt_no: number;
      attempt_lease_until: Date | null;
      attempt_uncertain: boolean;
      provider_message_id: string | null;
      outcome_state: OutcomeState | null;
      outcome_sequence: number | null;
    }[]
  >`
    select id, alert_id, resident_id, channel, delivery_key, batch_id, attempt_state, attempt_no,
           attempt_lease_until, attempt_uncertain, provider_message_id, outcome_state, outcome_sequence
      from deliveries where id = ${id}`;
  const r = rows[0];
  if (!r) return undefined;
  return {
    id: num(r.id),
    alertId: r.alert_id,
    residentId: num(r.resident_id),
    channel: r.channel,
    deliveryKey: r.delivery_key,
    batchId: num(r.batch_id),
    attemptState: r.attempt_state,
    attemptNo: num(r.attempt_no),
    attemptLeaseUntil: r.attempt_lease_until,
    attemptUncertain: r.attempt_uncertain,
    providerMessageId: r.provider_message_id,
    outcomeState: r.outcome_state,
    outcomeSequence: r.outcome_sequence === null ? null : num(r.outcome_sequence),
  };
}

export async function alertExists(sql: Queryable, alertId: string): Promise<boolean> {
  const rows = await sql<{ ok: boolean }[]>`
    select exists (select 1 from alerts where id = ${alertId}) as ok`;
  return one(rows, "alertExists").ok;
}

export type UnreachableDelivery = {
  deliveryId: number;
  residentId: number;
  address: string;
  channel: Channel;
  attemptState: AttemptState;
  attemptNo: number;
  outcomeState: OutcomeState | null;
};

/**
 * Deliveries of an alert that did not reach the resident, by delivery id, after `afterId`: the
 * attempt ended `failed` or `unknown`, or the provider accepted it and its receipt says `failed`.
 * An `unknown` one can still turn `accepted` when a receipt arrives.
 */
export async function listUnreachable(
  sql: Queryable,
  p: { alertId: string; afterId: number; limit: number },
): Promise<UnreachableDelivery[]> {
  const rows = await sql<
    {
      id: number;
      resident_id: number;
      address: string;
      channel: Channel;
      attempt_state: AttemptState;
      attempt_no: number;
      outcome_state: OutcomeState | null;
    }[]
  >`
    select d.id, d.resident_id, r.address, d.channel, d.attempt_state, d.attempt_no, d.outcome_state
      from deliveries d join residents r on r.id = d.resident_id
     where d.alert_id = ${p.alertId}
       and (d.attempt_state in ('failed', 'unknown') or d.outcome_state = 'failed')
       and d.id > ${p.afterId}
     order by d.id
     limit ${p.limit}`;
  return rows.map((r) => ({
    deliveryId: num(r.id),
    residentId: num(r.resident_id),
    address: r.address,
    channel: r.channel,
    attemptState: r.attempt_state,
    attemptNo: num(r.attempt_no),
    outcomeState: r.outcome_state,
  }));
}

export type ResidentDot = { id: number; lon: number; lat: number; channels: Channel[] };

/**
 * Up to `limit` residents inside the bbox (WGS84 degrees, border included), by id. The seed
 * places residents at random, so the lowest ids are an even sample of a crowded bbox.
 */
export async function residentsInBbox(
  sql: Queryable,
  bbox: { west: number; south: number; east: number; north: number },
  limit: number,
): Promise<ResidentDot[]> {
  const rows = await sql<{ id: number; lon: number; lat: number; channels: Channel[] }[]>`
    select id, ST_X(location) as lon, ST_Y(location) as lat, channels::text[] as channels
      from residents
     where location && ST_MakeEnvelope(${bbox.west}, ${bbox.south}, ${bbox.east}, ${bbox.north}, 4326)
     order by id
     limit ${limit}`;
  return rows.map((r) => ({
    id: num(r.id),
    lon: Number(r.lon),
    lat: Number(r.lat),
    channels: r.channels,
  }));
}

export type AreaMultiPolygon = { type: "MultiPolygon"; coordinates: [number, number][][][] };

/** The alert's stored area as GeoJSON; undefined when the alert does not exist. */
export async function alertArea(
  sql: Queryable,
  alertId: string,
): Promise<AreaMultiPolygon | undefined> {
  const rows = await sql<{ area: string }[]>`
    select ST_AsGeoJSON(area) as area from alerts where id = ${alertId}`;
  const row = rows[0];
  return row === undefined ? undefined : (JSON.parse(row.area) as AreaMultiPolygon);
}
