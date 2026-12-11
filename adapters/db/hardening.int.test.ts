// Adversarial checks: privilege escapes for af_app beyond plain UPDATE, and concurrent callers of
// the multi-row functions (batch claims, the reaper, fan-out, receipts) that share counter shards.
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import type { Receipt } from "../../contracts/fake-provider.ts";
import {
  alertWithDeliveries,
  insertResidents,
  insertResidentsInSquare,
  recount,
} from "./fixtures.ts";
import {
  applyReceipt,
  claimBatchDeliveries,
  claimDelivery,
  createAlert,
  fanoutChunk,
  readDelivery,
  reapExpiredLeases,
  recordAttempt,
} from "./repo.ts";
import { SQUARE } from "./fixtures.ts";
import { startPostgres, type TestDb, type TestPostgres } from "./testing.ts";

let pg: TestPostgres;
beforeAll(async () => {
  pg = await startPostgres();
});
afterAll(async () => {
  await pg?.stop();
});

async function sqlState(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return String((e as { code?: unknown }).code);
  }
  return "no error";
}

const soon = () => new Date(Date.now() + 60_000);

describe("af_app privilege escapes", () => {
  let db: TestDb;
  let deliveryId: number;
  let alertId: string;
  beforeAll(async () => {
    db = await pg.freshDb();
    await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05 }]);
    const a = await alertWithDeliveries(db);
    alertId = a.alertId;
    deliveryId = a.deliveryIds[0]!;
  });

  test("no CREATE on schema public or the database; no TRUNCATE, DELETE, upsert or COPY into protected tables", async () => {
    const [p] = await db.app<{ schema: boolean; database: boolean }[]>`
      select has_schema_privilege('af_app', 'public', 'CREATE') as schema,
             has_database_privilege('af_app', current_database(), 'CREATE') as database`;
    expect(p).toEqual({ schema: false, database: false });
    expect(await sqlState(db.app`create table public.x (id int)`)).toBe("42501");
    expect(
      await sqlState(db.app`create function public.now() returns int language sql return 1`),
    ).toBe("42501");
    for (const t of ["deliveries", "progress_counters", "receipts_log", "attempt_log", "batches"]) {
      expect(await sqlState(db.app.unsafe(`truncate ${t} cascade`)), t).toBe("42501");
      expect(await sqlState(db.app.unsafe(`delete from ${t}`)), t).toBe("42501");
    }
    // INSERT ... ON CONFLICT DO UPDATE needs UPDATE.
    expect(
      await sqlState(db.app`
        insert into alert_channels (alert_id, channel, mode, max_attempts)
        values (${alertId}, 'sms', 'keyed', 100)
        on conflict (alert_id, channel) do update set max_attempts = 100`),
    ).toBe("42501");
    expect(await sqlState(db.app`copy deliveries (attempt_state) from stdin`)).toBe("42501");
    // Locking rows without UPDATE is refused too (no way to stall the reaper or a claim).
    expect(await sqlState(db.app`select id from deliveries for update`)).toBe("42501");
  });

  test("a temp table or function named like a protected object does not redirect the SECURITY DEFINER functions", async () => {
    await db.app
      .begin(async (tx) => {
        await tx`create temp table deliveries (id bigint, attempt_state text)`;
        await tx`create temp table progress_counters (alert_id uuid)`;
        const r = await claimDelivery(tx, { deliveryId, leaseUntil: soon() });
        expect(r).toMatchObject({ applied: true, state: "sending" });
        const [real] = await tx<{ s: string }[]>`
        select attempt_state::text as s from public.deliveries where id = ${deliveryId}`;
        expect(real?.s).toBe("sending");
        throw new Error("rollback");
      })
      .catch((e: unknown) => {
        if ((e as Error).message !== "rollback") throw e;
      });
    const rc = await recount(db.owner);
    expect(rc.counters).toEqual(rc.rows);
  });

  test("attempt_step and outcome_step are pure: calling them writes nothing", async () => {
    const before = await readDelivery(db.app, deliveryId);
    await db.app`select attempt_step('sending', 1, false, false, 'keyed', 5, 1, 'accepted', false)`;
    await db.app`select outcome_step(null, null, 'delivered', 2)`;
    expect(await readDelivery(db.app, deliveryId)).toEqual(before);
  });
});

describe("concurrency", () => {
  test("batch claims and the reaper on many batches of one alert and channel never deadlock on counter shards", async () => {
    const db = await pg.freshDb({ appMax: 24 });
    await insertResidentsInSquare(db.owner, 1_200);
    const { alertId } = await alertWithDeliveries(db, { batchSize: 50 }); // 24 batches
    const batches = await db.app<{ id: number }[]>`
      select id from batches where alert_id = ${alertId} order by id`;
    expect(batches).toHaveLength(24);
    const past = new Date(Date.now() - 1_000);
    const claimed = await Promise.all(
      batches.map((b, i) =>
        claimBatchDeliveries(db.app, { batchId: b.id, leaseUntil: past, worker: `w${i}` }),
      ),
    );
    expect(claimed.flat()).toHaveLength(1_200);
    // Reapers race each other and new claims on the batches they create.
    const reaped = await Promise.all(
      Array.from({ length: 6 }, () => reapExpiredLeases(db.app, { limit: 300, batchSize: 50 })),
    );
    expect(reaped.flat()).toHaveLength(1_200);
    const again = await db.app<{ id: number }[]>`
      select id from batches where alert_id = ${alertId} and origin = 'reaper' order by id`;
    const claimedAgain = await Promise.all(
      again.map((b, i) =>
        claimBatchDeliveries(db.app, { batchId: b.id, leaseUntil: soon(), worker: `v${i}` }),
      ),
    );
    expect(claimedAgain.flat()).toHaveLength(1_200);
    const rc = await recount(db.owner);
    expect(rc.counters).toEqual(rc.rows);
    await db.end();
  });

  test("two workers recording for the same delivery at once: one wins, the other is rejected and logged", async () => {
    const db = await pg.freshDb({ appMax: 8 });
    await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05 }]);
    for (let i = 0; i < 20; i++) {
      const { deliveryIds } = await alertWithDeliveries(db);
      const id = deliveryIds[0]!;
      await claimDelivery(db.app, { deliveryId: id, leaseUntil: soon() });
      const results = await Promise.all([
        recordAttempt(db.app, { deliveryId: id, attemptNo: 1, toState: "accepted", worker: "a" }),
        recordAttempt(db.app, { deliveryId: id, attemptNo: 1, toState: "queued", worker: "b" }),
        claimDelivery(db.app, { deliveryId: id, leaseUntil: soon(), worker: "c" }),
      ]);
      const d = await readDelivery(db.app, id);
      // The two results for sending(1) race; exactly one applies. A claim can only win after a requeue.
      expect(results[0].applied !== results[1].applied).toBe(true);
      if (results[0].applied) expect(d?.attemptState).toBe("accepted");
      else expect(["queued", "sending"]).toContain(d?.attemptState);
      const [log] = await db.app<{ n: number }[]>`
        select count(*)::int8 as n from attempt_log where delivery_id = ${id} and not applied`;
      expect(log?.n).toBeGreaterThanOrEqual(1);
    }
    const rc = await recount(db.owner);
    expect(rc.counters).toEqual(rc.rows);
    await db.end();
  });

  test("a claim racing the reaper on an expired lease: never both, counters still match", async () => {
    const db = await pg.freshDb({ appMax: 8 });
    await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05 }]);
    for (let i = 0; i < 20; i++) {
      const { deliveryIds } = await alertWithDeliveries(db);
      const id = deliveryIds[0]!;
      await claimDelivery(db.app, { deliveryId: id, leaseUntil: new Date(Date.now() - 1_000) });
      const [rec, reaped] = await Promise.all([
        recordAttempt(db.app, { deliveryId: id, attemptNo: 1, toState: "accepted" }),
        reapExpiredLeases(db.app, {}),
      ]);
      const mine = reaped.filter((r) => r.deliveryId === id);
      expect(rec.applied !== (mine.length === 1 && mine[0]!.state === "queued")).toBe(true);
      const d = await readDelivery(db.app, id);
      expect(d?.attemptState).toBe(rec.applied ? "accepted" : "queued");
    }
    const rc = await recount(db.owner);
    expect(rc.counters).toEqual(rc.rows);
    await db.end();
  });

  test("the same receipt delivered concurrently is applied exactly once", async () => {
    const db = await pg.freshDb({ appMax: 16 });
    await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05 }]);
    for (let i = 0; i < 10; i++) {
      const { deliveryIds } = await alertWithDeliveries(db);
      const d = await readDelivery(db.app, deliveryIds[0]!);
      const r = {
        receiptId: `same-${i}`,
        providerMessageId: `pm-${i}`,
        clientReference: d!.deliveryKey,
        channel: "sms",
        status: "delivered",
        sequence: 2,
        occurredAt: new Date().toISOString(),
      } as Receipt;
      const results = await Promise.all(Array.from({ length: 8 }, () => applyReceipt(db.app, r)));
      expect(results.filter((x) => x === "applied")).toHaveLength(1);
      expect(results.filter((x) => x === "duplicate")).toHaveLength(7);
      const [row] = await db.app<{ duplicate_count: number }[]>`
        select duplicate_count from receipts_log where receipt_id = ${r.receiptId}`;
      expect(row?.duplicate_count).toBe(7);
    }
    const rc = await recount(db.owner);
    expect(rc.counters).toEqual(rc.rows);
    await db.end();
  });

  test("fan-out chunks run concurrently for one alert insert each delivery once", async () => {
    const db = await pg.freshDb({ appMax: 8 });
    await insertResidentsInSquare(db.owner, 2_000, ["sms", "email"]);
    const alertId = await createAlert(db.app, {
      area: SQUARE,
      message: { title: "T", body: "B" },
      channels: ["sms", "email"],
    });
    // Ownerless chunks (the job row lock serializes them) racing until the job is done.
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (;;) {
          const r = await fanoutChunk(db.app, { alertId, chunkSize: 300, batchSize: 100 });
          if (r.done) return;
        }
      }),
    );
    const [n] = await db.app<{ n: number; keys: number }[]>`
      select count(*)::int8 as n, count(distinct delivery_key)::int8 as keys
        from deliveries where alert_id = ${alertId}`;
    expect(n).toEqual({ n: 4_000, keys: 4_000 });
    const [b] = await db.app<{ s: number }[]>`
      select sum(delivery_count)::int8 as s from batches where alert_id = ${alertId}`;
    expect(b?.s).toBe(4_000);
    const rc = await recount(db.owner);
    expect(rc.counters).toEqual(rc.rows);
    await db.end();
  });
});
