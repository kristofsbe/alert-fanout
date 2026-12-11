// Schema, privileges, fan-out, geometry and seeding against the real PostGIS image.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { SQUARE, insertResidents, insertResidentsInSquare, recount } from "./fixtures.ts";
import { loadMigrations, migrate } from "./migrate.ts";
import {
  FANOUT_LEASE_LOST,
  alertTraceParent,
  claimDelivery,
  claimFanoutJobs,
  createAlert,
  fanoutChunk,
  readProgress,
  recordAttempt,
} from "./repo.ts";
import { seedResidents } from "./seed.ts";
import { startPostgres, type TestDb, type TestPostgres } from "./testing.ts";

let pg: TestPostgres;
beforeAll(async () => {
  pg = await startPostgres();
});
afterAll(async () => {
  await pg?.stop();
});

const message = { title: "Flood warning", body: "Move to higher ground." };

async function sqlState(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return String((e as { code?: unknown }).code);
  }
  return "no error";
}

describe("migrations", () => {
  test("a second run applies nothing and every file is recorded", async () => {
    const db = await pg.freshDb();
    expect(await migrate(db.owner)).toEqual([]);
    const rows = await db.owner<
      { version: string }[]
    >`select version from schema_migrations order by 1`;
    const files = await loadMigrations();
    expect(rows.map((r) => r.version)).toEqual(files.map((f) => f.version));
  });

  test("every function that writes attempt, outcome or counters is SECURITY DEFINER with a fixed search_path", async () => {
    const db = await pg.freshDb();
    const rows = await db.owner<{ name: string; definer: boolean; config: string[] | null }[]>`
      select p.proname as name, p.prosecdef as definer, p.proconfig as config
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public'
         and p.proname in ('record_attempt', 'claim_delivery', 'claim_batch_deliveries', 'claim_delivery_for_send',
           'apply_receipt', 'reap_expired_leases', 'fanout_chunk', 'claim_fanout_jobs',
           'claim_batches', 'mark_batch_published')`;
    expect(rows).toHaveLength(10);
    for (const r of rows) {
      expect(r.definer, r.name).toBe(true);
      expect(r.config, r.name).toContain("search_path=pg_catalog, public, pg_temp");
    }
  });
});

describe("af_app privileges", () => {
  let db: TestDb;
  let deliveryId: number;
  let alertId: string;
  beforeAll(async () => {
    db = await pg.freshDb();
    await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05 }]);
    alertId = await createAlert(db.app, { area: SQUARE, message, channels: ["sms"] });
    await fanoutChunk(db.app, { alertId, chunkSize: 100, batchSize: 10 });
    const [d] = await db.app<{ id: number }[]>`select id from deliveries`;
    deliveryId = d!.id;
  });

  const attemptColumns = [
    "attempt_state",
    "attempt_no",
    "attempt_lease_until",
    "attempt_uncertain",
    "provider_message_id",
    "attempt_updated_at",
  ];
  const outcomeColumns = ["outcome_state", "outcome_sequence", "outcome_updated_at"];

  test("no UPDATE on any attempt or outcome column (column privileges)", async () => {
    for (const col of [...attemptColumns, ...outcomeColumns, "batch_id"]) {
      const [row] = await db.app<{ ok: boolean }[]>`
        select has_column_privilege('af_app', 'deliveries', ${col}, 'UPDATE') as ok`;
      expect(row?.ok, col).toBe(false);
    }
  });

  test("af_app stores an alert's traceparent but cannot change it; a malformed one is refused", async () => {
    const traceParent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const traced = await createAlert(
      db.app,
      { area: SQUARE, message, channels: ["sms"] },
      { traceParent },
    );
    expect(await alertTraceParent(db.app, traced)).toBe(traceParent);
    expect(await alertTraceParent(db.app, alertId)).toBeNull();
    expect(await sqlState(db.app`update alerts set trace_parent = null where id = ${traced}`)).toBe(
      "42501",
    );
    expect(
      await sqlState(
        createAlert(db.app, { area: SQUARE, message, channels: ["sms"] }, { traceParent: "x" }),
      ),
    ).toBe("23514");
  });

  test("updating attempt, outcome or counter columns fails with insufficient_privilege", async () => {
    expect(
      await sqlState(
        db.app`update deliveries set attempt_state = 'accepted' where id = ${deliveryId}`,
      ),
    ).toBe("42501");
    expect(
      await sqlState(db.app`update deliveries set attempt_no = 9 where id = ${deliveryId}`),
    ).toBe("42501");
    expect(
      await sqlState(
        db.app`update deliveries set outcome_state = 'delivered', outcome_sequence = 2 where id = ${deliveryId}`,
      ),
    ).toBe("42501");
    expect(await sqlState(db.app`update progress_counters set accepted = accepted + 1`)).toBe(
      "42501",
    );
    expect(
      await sqlState(
        db.app`insert into progress_counters (alert_id, channel, shard, accepted) values (${alertId}, 'email', 0, 1)`,
      ),
    ).toBe("42501");
    expect(await sqlState(db.app`delete from deliveries`)).toBe("42501");
    expect(await sqlState(db.app`update batches set published_at = now()`)).toBe("42501");
    expect(await sqlState(db.app`update fanout_jobs set done = true`)).toBe("42501");
    expect(
      await sqlState(
        db.app`insert into receipts_log (channel, receipt_id, provider_message_id, client_reference, status, sequence, occurred_at, result)
               values ('sms', 'r', 'p', 'c', 'sent', 1, now(), 'applied')`,
      ),
    ).toBe("42501");
    expect(
      await sqlState(db.app`insert into attempt_log (delivery_id) values (${deliveryId})`),
    ).toBe("42501");
  });

  test("internal helpers are not executable; the public functions are", async () => {
    expect(
      await sqlState(
        db.app`select _apply_attempt(${deliveryId}, 1, 'accepted', false, null, null, 'worker', null, null, true)`,
      ),
    ).toBe("42501");
    expect(
      await sqlState(
        db.app`select _count_move(${alertId}, 'sms', 1, null, 'accepted', null, null)`,
      ),
    ).toBe("42501");
    const lease = new Date(Date.now() + 60_000);
    const claimed = await claimDelivery(db.app, { deliveryId, leaseUntil: lease });
    expect(claimed).toEqual({ applied: true, state: "sending", attemptNo: 1, reason: null });
    const r = await recordAttempt(db.app, {
      deliveryId,
      attemptNo: 1,
      toState: "accepted",
      providerMessageId: "pm-1",
    });
    expect(r.state).toBe("accepted");
    const p = await readProgress(db.app, alertId);
    expect(p.totals).toMatchObject({ total: 1, accepted: 1, queued: 0, sending: 0 });
  });
});

describe("deliveries and fan-out", () => {
  test("UNIQUE (alert, resident, channel) and the delivery key format hold for direct inserts", async () => {
    const db = await pg.freshDb();
    await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05 }]);
    const alertId = await createAlert(db.app, { area: SQUARE, message, channels: ["sms"] });
    await fanoutChunk(db.app, { alertId, chunkSize: 10, batchSize: 10 });
    const [d] = await db.owner<
      { resident_id: number; batch_id: number }[]
    >`select * from deliveries`;
    const dup = db.owner`
      insert into deliveries (alert_id, resident_id, channel, delivery_key, batch_id)
      values (${alertId}, ${d!.resident_id}, 'sms', ${"a".repeat(64)}, ${d!.batch_id})`;
    expect(await sqlState(dup)).toBe("23505");
    const badKey = db.owner`
      insert into deliveries (alert_id, resident_id, channel, delivery_key, batch_id)
      values (${alertId}, ${d!.resident_id}, 'email', 'not-hex', ${d!.batch_id})`;
    expect(await sqlState(badKey)).toBe("23514");
  });

  test("delivery_key is hex SHA-256 of alertId:residentId:channel", async () => {
    const db = await pg.freshDb();
    await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05, channels: ["sms", "push"] }]);
    const alertId = await createAlert(db.app, { area: SQUARE, message, channels: ["sms", "push"] });
    await fanoutChunk(db.app, { alertId, chunkSize: 10, batchSize: 10 });
    const rows = await db.app<{ resident_id: number; channel: string; delivery_key: string }[]>`
      select resident_id, channel, delivery_key from deliveries`;
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      const expected = createHash("sha256")
        .update(`${alertId}:${r.resident_id}:${r.channel}`)
        .digest("hex");
      expect(r.delivery_key).toBe(expected);
    }
  });

  test("fan-out in chunks: one delivery per preferred channel, batches per channel, counters, repeat inserts nothing", async () => {
    const db = await pg.freshDb();
    await insertResidentsInSquare(db.owner, 23, ["sms", "email"]);
    await insertResidents(db.owner, [
      { lon: 4.05, lat: 51.05, channels: ["push"] }, // push only: no delivery for an sms+email alert
      { lon: 5.0, lat: 51.05, channels: ["sms"] }, // outside the area
    ]);
    const alertId = await createAlert(db.app, {
      area: SQUARE,
      message,
      channels: ["sms", "email"],
    });
    const results = [];
    for (;;) {
      const r = await fanoutChunk(db.app, { alertId, chunkSize: 5, batchSize: 4 });
      results.push(r);
      if (r.done) break;
    }
    // 24 residents inside (23 + the push-only one): 5 chunks of 5, the last short.
    expect(results.map((r) => r.inserted)).toEqual([10, 10, 10, 10, 6]);
    expect(results.at(-1)!.done).toBe(true);
    const [n] = await db.app<{ deliveries: number; batches: number; in_batches: number }[]>`
      select (select count(*) from deliveries)::int8 as deliveries,
             (select count(*) from batches)::int8 as batches,
             (select sum(delivery_count) from batches)::int8 as in_batches`;
    // Batches never span chunks: 4 full chunks x 2 channels x 2 batches (5 = 4 + 1), then 2.
    expect(n).toEqual({ deliveries: 46, batches: 18, in_batches: 46 });
    const bad = await db.app`
      select b.id from batches b join deliveries d on d.batch_id = b.id
       group by b.id, b.delivery_count, b.channel having count(*) <> b.delivery_count
          or bool_or(d.channel <> b.channel) or count(*) > 4`;
    expect(bad).toHaveLength(0);
    const p = await readProgress(db.app, alertId);
    expect(p.fanoutDone).toBe(true);
    expect(p.channels.map((c) => [c.channel, c.total, c.queued])).toEqual([
      ["sms", 23, 23],
      ["email", 23, 23],
    ]);

    // A chunk repeated after a crash (cursor rolled back) finds every row present.
    await db.owner`update fanout_jobs set cursor_resident_id = 0, done = false where alert_id = ${alertId}`;
    const again = await fanoutChunk(db.app, { alertId, chunkSize: 1000, batchSize: 4 });
    expect(again).toMatchObject({ inserted: 0, batches: 0, done: true });
    const [after] = await db.app<{ c: number }[]>`select count(*)::int8 as c from deliveries`;
    expect(after!.c).toBe(46);
    const rc = await recount(db.owner);
    expect(rc.counters).toEqual(rc.rows);
  });

  test("a chunk rolled back with its transaction leaves no deliveries, batches or cursor move", async () => {
    const db = await pg.freshDb();
    await insertResidentsInSquare(db.owner, 6);
    const alertId = await createAlert(db.app, { area: SQUARE, message, channels: ["sms"] });
    await db.app
      .begin(async (tx) => {
        await fanoutChunk(tx, { alertId, chunkSize: 3, batchSize: 2 });
        throw new Error("crash after the chunk, before commit");
      })
      .catch(() => {});
    const [n] = await db.app<{ d: number; b: number; cursor: number }[]>`
      select (select count(*) from deliveries)::int8 as d, (select count(*) from batches)::int8 as b,
             (select cursor_resident_id from fanout_jobs) as cursor`;
    expect(n).toEqual({ d: 0, b: 0, cursor: 0 });
    const r = await fanoutChunk(db.app, { alertId, chunkSize: 3, batchSize: 2 });
    expect(r).toMatchObject({ inserted: 3, batches: 2 });
  });

  test("fan-out lease: only the holder may run a chunk", async () => {
    const db = await pg.freshDb();
    await insertResidentsInSquare(db.owner, 4);
    const alertId = await createAlert(db.app, { area: SQUARE, message, channels: ["sms"] });
    const lease = new Date(Date.now() + 60_000);
    expect(await claimFanoutJobs(db.app, { owner: "a", limit: 10, leaseUntil: lease })).toEqual([
      alertId,
    ]);
    expect(await claimFanoutJobs(db.app, { owner: "b", limit: 10, leaseUntil: lease })).toEqual([]);
    expect(
      await sqlState(fanoutChunk(db.app, { alertId, chunkSize: 2, batchSize: 2, owner: "b" })),
    ).toBe(FANOUT_LEASE_LOST);
    const r = await fanoutChunk(db.app, { alertId, chunkSize: 2, batchSize: 2, owner: "a" });
    expect(r.inserted).toBe(2);
    // Expired: another owner takes over.
    const later = new Date(Date.now() + 120_000);
    expect(
      await claimFanoutJobs(db.app, { owner: "b", limit: 10, leaseUntil: later, now: later }),
    ).toEqual([alertId]);
    expect(
      await sqlState(fanoutChunk(db.app, { alertId, chunkSize: 2, batchSize: 2, owner: "a" })),
    ).toBe(FANOUT_LEASE_LOST);
  });
});

describe("geometry", () => {
  test("border fixture: on an edge and on a vertex are inside; 1e-9 degrees outside is not", async () => {
    const db = await pg.freshDb();
    const [inside, onEdge, onVertex, outsideLat, outsideLon, farAway] = await insertResidents(
      db.owner,
      [
        { lon: 4.05, lat: 51.05 },
        { lon: 4.05, lat: 51.0 },
        { lon: 4.1, lat: 51.1 },
        { lon: 4.05, lat: 51.0 - 1e-9 },
        { lon: 4.1 + 1e-9, lat: 51.05 },
        { lon: 3.0, lat: 50.0 },
      ],
    );
    const alertId = await createAlert(db.app, { area: SQUARE, message, channels: ["sms"] });
    await fanoutChunk(db.app, { alertId, chunkSize: 100, batchSize: 100 });
    const rows = await db.app<{ resident_id: number }[]>`
      select resident_id from deliveries order by resident_id`;
    expect(rows.map((r) => r.resident_id)).toEqual([inside, onEdge, onVertex]);
    expect([outsideLat, outsideLon, farAway].every((id) => id !== undefined)).toBe(true);
  });

  test("the area is stored frozen as a MultiPolygon in EPSG:4326; an invalid area is rejected", async () => {
    const db = await pg.freshDb();
    const alertId = await createAlert(db.app, { area: SQUARE, message, channels: ["sms"] });
    const [a] = await db.app<{ t: string; srid: number }[]>`
      select GeometryType(area) as t, ST_SRID(area) as srid from alerts where id = ${alertId}`;
    expect(a).toEqual({ t: "MULTIPOLYGON", srid: 4326 });
    const bowtie = {
      type: "Polygon" as const,
      coordinates: [
        [
          [4.0, 51.0],
          [4.1, 51.1],
          [4.1, 51.0],
          [4.0, 51.1],
          [4.0, 51.0],
        ] as [number, number][],
      ],
    };
    expect(await sqlState(createAlert(db.app, { area: bowtie, message, channels: ["sms"] }))).toBe(
      "23514",
    );
    const [n] = await db.app<{ alerts: number; jobs: number }[]>`
      select (select count(*) from alerts)::int8 as alerts, (select count(*) from fanout_jobs)::int8 as jobs`;
    expect(n).toEqual({ alerts: 1, jobs: 1 });
  });
});

describe("seed", () => {
  test("300,000 residents load in well under a minute", async () => {
    const db = await pg.freshDb();
    const r = await seedResidents(db.owner, { count: 300_000, seed: 1 });
    expect(r.count).toBe(300_000);
    expect(r.ms).toBeLessThan(45_000);
    const [n] = await db.owner<{ c: number; max: number }[]>`
      select count(*)::int8 as c, max(id) as max from residents`;
    expect(n).toEqual({ c: 300_000, max: 300_000 });

    // Fan-out over the western half of the seeded town, as the fan-out worker runs it.
    const west = {
      type: "Polygon" as const,
      coordinates: [
        [
          [4.4, 50.98],
          [4.475, 50.98],
          [4.475, 51.08],
          [4.4, 51.08],
          [4.4, 50.98],
        ] as [number, number][],
      ],
    };
    const alertId = await createAlert(db.app, {
      area: west,
      message,
      channels: ["sms", "email", "push"],
    });
    const started = performance.now();
    let chunks = 0;
    for (;;) {
      chunks++;
      if ((await fanoutChunk(db.app, { alertId, chunkSize: 1000, batchSize: 500 })).done) break;
    }
    const fanoutMs = Math.round(performance.now() - started);
    const [expected] = await db.owner<{ c: number }[]>`
      select sum(cardinality(r.channels))::int8 as c from residents r, alerts a
       where a.id = ${alertId} and ST_Covers(a.area, r.location)`;
    const p = await readProgress(db.app, alertId);
    expect(p.totals.total).toBe(expected!.c);
    console.info(
      `seed: 300000 residents in ${r.ms} ms; fan-out: ${p.totals.total} deliveries in ${chunks} chunks, ${fanoutMs} ms`,
    );
  });
});
