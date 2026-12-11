// Small fixtures shared by the integration tests.
import type { Channel, CreateAlertRequest } from "../../contracts/alerts.ts";
import type { ProviderMode } from "../../contracts/fake-provider.ts";
import type { Db } from "./client.ts";
import { createAlert, fanoutChunk } from "./repo.ts";

/** Square 4.0..4.1 x 51.0..51.1 as a GeoJSON Polygon. */
export const SQUARE: CreateAlertRequest["area"] = {
  type: "Polygon",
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

export type ResidentFixture = { lon: number; lat: number; channels?: Channel[] };

/** Inserts residents as the owner; returns their ids in order. */
export async function insertResidents(owner: Db, residents: ResidentFixture[]): Promise<number[]> {
  const ids: number[] = [];
  for (const r of residents) {
    const [row] = await owner<{ id: number }[]>`
      insert into residents (address, location, phone, email, push_token, channels)
      values ('Street 1 nr 1', ST_SetSRID(ST_MakePoint(${r.lon}, ${r.lat}), 4326),
              '+999000000000', 'resident@example.test', 'push-0',
              ${r.channels ?? ["sms"]}::channel[])
      returning id`;
    if (!row) throw new Error("insert failed");
    ids.push(row.id);
  }
  return ids;
}

/** Inserts `count` residents spread inside SQUARE, all preferring `channels`. */
export async function insertResidentsInSquare(
  owner: Db,
  count: number,
  channels: Channel[] = ["sms"],
): Promise<void> {
  await owner`
    insert into residents (address, location, phone, email, push_token, channels)
    select 'Street ' || g || ' nr 1',
           ST_SetSRID(ST_MakePoint(4.01 + (g % 90) * 0.001, 51.01 + (g / 90) * 0.0001), 4326),
           '+999' || lpad(g::text, 9, '0'), 'resident-' || g || '@example.test', 'push-' || g,
           ${channels}::channel[]
      from generate_series(1, ${count}) g`;
}

/** An alert over SQUARE for one channel, fanned out completely; returns its id and delivery ids. */
export async function alertWithDeliveries(
  db: { app: Db },
  opts: { channel?: Channel; mode?: ProviderMode; maxAttempts?: number; batchSize?: number } = {},
): Promise<{ alertId: string; deliveryIds: number[] }> {
  const channel = opts.channel ?? "sms";
  const alertId = await createAlert(
    db.app,
    { area: SQUARE, message: { title: "Test", body: "Test body" }, channels: [channel] },
    {
      modes: { [channel]: opts.mode ?? "keyed" },
      maxAttempts: { [channel]: opts.maxAttempts ?? 5 },
    },
  );
  for (;;) {
    const r = await fanoutChunk(db.app, {
      alertId,
      chunkSize: 10_000,
      batchSize: opts.batchSize ?? 500,
    });
    if (r.done) break;
  }
  const rows = await db.app<{ id: number }[]>`
    select id from deliveries where alert_id = ${alertId} order by id`;
  return { alertId, deliveryIds: rows.map((r) => r.id) };
}

export type Recount = { counters: Record<string, number>; rows: Record<string, number> };

/** Counter shards summed vs. a recount from the delivery rows, per alert and channel. */
export async function recount(owner: Db): Promise<Recount> {
  const counters = await owner<{ k: string; v: number }[]>`
    select alert_id || '/' || channel || '/' || col as k, sum(v)::int8 as v
      from progress_counters,
           lateral (values ('total', total), ('queued', queued), ('sending', sending),
                           ('accepted', accepted), ('failed', failed), ('unknown', unknown),
                           ('outcome_sent', outcome_sent), ('outcome_delivered', outcome_delivered),
                           ('outcome_failed', outcome_failed)) x(col, v)
     group by 1 having sum(v) <> 0`;
  const rows = await owner<{ k: string; v: number }[]>`
    select k, count(*)::int8 as v from (
      select alert_id || '/' || channel || '/total' as k from deliveries
      union all select alert_id || '/' || channel || '/' || attempt_state from deliveries
      union all select alert_id || '/' || channel || '/outcome_' || outcome_state from deliveries
       where outcome_state is not null
    ) s group by k`;
  return {
    counters: Object.fromEntries(counters.map((r) => [r.k, r.v])),
    rows: Object.fromEntries(rows.map((r) => [r.k, r.v])),
  };
}
