// The delivery protocol in SQL: every row of the attempt transition table (docs/design.md),
// receipts, the lease reaper in both modes, and the outbox.
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import type { Channel } from "../../contracts/alerts.ts";
import type { ProviderMode, Receipt, ReceiptStatus } from "../../contracts/fake-provider.ts";
import { alertWithDeliveries, insertResidents, recount } from "./fixtures.ts";
import {
  applyReceipt,
  claimBatchDeliveries,
  claimBatches,
  claimDelivery,
  listUnreachable,
  markBatchPublished,
  readDelivery,
  reapExpiredLeases,
  recordAttempt,
  type AttemptState,
  type RecordAttempt,
} from "./repo.ts";
import { startPostgres, type TestDb, type TestPostgres } from "./testing.ts";

let pg: TestPostgres;
let db: TestDb;
beforeAll(async () => {
  pg = await startPostgres();
  db = await pg.freshDb();
  // One resident: every alert below gets exactly one sms delivery.
  await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05 }]);
});
afterAll(async () => {
  // Every counter shard equals a recount from the rows after all the tests in this file.
  const rc = await recount(db.owner);
  expect(rc.counters).toEqual(rc.rows);
  await pg?.stop();
});

const soon = () => new Date(Date.now() + 60_000);
const past = () => new Date(Date.now() - 1_000);
const farFuture = () => new Date(Date.now() + 3_600_000);

type D = { id: number; key: string; alertId: string };
async function fresh(mode: ProviderMode = "keyed", maxAttempts = 5): Promise<D> {
  const { alertId, deliveryIds } = await alertWithDeliveries(db, { mode, maxAttempts });
  const id = deliveryIds[0]!;
  const d = await readDelivery(db.app, id);
  return { id, key: d!.deliveryKey, alertId };
}

const claim = (d: D, leaseUntil = soon()) =>
  claimDelivery(db.app, { deliveryId: d.id, leaseUntil, worker: "w1" });
const rec = (d: D, attemptNo: number, toState: AttemptState, extra: Partial<RecordAttempt> = {}) =>
  recordAttempt(db.app, { deliveryId: d.id, attemptNo, toState, worker: "w1", ...extra });
let receiptSeq = 0;
const receipt = (
  d: D,
  status: ReceiptStatus,
  receiptId = `r${++receiptSeq}`,
  channel: Channel = "sms",
) =>
  applyReceipt(db.app, {
    receiptId,
    providerMessageId: `pm-${d.id}`,
    clientReference: d.key,
    channel,
    status,
    sequence: status === "sent" ? 1 : 2,
    occurredAt: new Date().toISOString(),
  } as Receipt);
const state = async (d: D) => {
  const r = await readDelivery(db.app, d.id);
  return {
    state: r!.attemptState,
    no: r!.attemptNo,
    uncertain: r!.attemptUncertain,
    outcome: r!.outcomeState,
  };
};
const countBatches = async () => {
  const [row] = await db.app<{ n: number }[]>`select count(*)::int8 as n from batches`;
  return row?.n;
};
const log = (d: D) =>
  db.app<
    {
      applied: boolean;
      reason: string;
      requested_attempt_no: number;
      current_attempt_no: number;
      source: string;
    }[]
  >`
    select applied, reason, requested_attempt_no, current_attempt_no, source
      from attempt_log where delivery_id = ${d.id} order by id`;

describe("attempt transition table", () => {
  test("queued(n) -> sending(n) + lease (compare-and-set claim)", async () => {
    const d = await fresh();
    expect(await claim(d)).toEqual({ applied: true, state: "sending", attemptNo: 1, reason: null });
    const r = await readDelivery(db.app, d.id);
    expect(r!.attemptLeaseUntil).toBeInstanceOf(Date);
    // A second claimer loses; claim_delivery does not log, record_attempt does.
    expect(await claim(d)).toMatchObject({
      applied: false,
      state: "sending",
      reason: "not_claimable",
    });
    expect(await rec(d, 1, "sending", { leaseUntil: soon() })).toMatchObject({
      applied: false,
      reason: "not_claimable",
    });
    expect((await log(d)).map((l) => l.reason)).toEqual(["not_claimable"]);
  });

  test("sending(n) -> accepted(n) on 2xx, with the provider message id", async () => {
    const d = await fresh();
    await claim(d);
    expect(await rec(d, 1, "accepted", { providerMessageId: "pm-x" })).toEqual({
      applied: true,
      state: "accepted",
      attemptNo: 1,
      reason: null,
    });
    expect((await readDelivery(db.app, d.id))!.providerMessageId).toBe("pm-x");
  });

  test("sending(n) -> queued(n+1) on definite non-acceptance with attempts left", async () => {
    const d = await fresh();
    await claim(d);
    expect(await rec(d, 1, "queued")).toEqual({
      applied: true,
      state: "queued",
      attemptNo: 2,
      reason: null,
    });
    expect(await state(d)).toMatchObject({ state: "queued", no: 2, uncertain: false });
    const r = await readDelivery(db.app, d.id);
    expect(r!.attemptLeaseUntil).toBeNull();
  });

  test("keyed: sending(n) -> queued(n+1) on an ambiguous result, and the delivery becomes uncertain", async () => {
    const d = await fresh("keyed");
    await claim(d);
    expect(await rec(d, 1, "queued", { ambiguous: true })).toMatchObject({
      applied: true,
      state: "queued",
      attemptNo: 2,
    });
    expect(await state(d)).toMatchObject({ uncertain: true });
  });

  test("sending(n) -> failed(n) on 400", async () => {
    const d = await fresh();
    await claim(d);
    expect(await rec(d, 1, "failed")).toEqual({
      applied: true,
      state: "failed",
      attemptNo: 1,
      reason: null,
    });
  });

  test("sending(n) -> failed(n) on definite non-acceptance with no attempts left", async () => {
    const d = await fresh("keyed", 2);
    await claim(d);
    await rec(d, 1, "queued");
    await claim(d);
    expect(await rec(d, 2, "queued")).toEqual({
      applied: true,
      state: "failed",
      attemptNo: 2,
      reason: "attempts_exhausted",
    });
    expect((await log(d)).map((l) => [l.applied, l.reason])).toEqual([
      [true, "attempts_exhausted"],
    ]);
  });

  test("unkeyed: sending(n) -> unknown(n) on an ambiguous result; a requested resend is coerced", async () => {
    const a = await fresh("unkeyed");
    await claim(a);
    expect(await rec(a, 1, "unknown", { ambiguous: true })).toEqual({
      applied: true,
      state: "unknown",
      attemptNo: 1,
      reason: null,
    });
    const b = await fresh("unkeyed");
    await claim(b);
    expect(await rec(b, 1, "queued", { ambiguous: true })).toEqual({
      applied: true,
      state: "unknown",
      attemptNo: 1,
      reason: "unkeyed_no_resend",
    });
    expect(await state(b)).toMatchObject({ uncertain: true });
    expect((await log(b)).map((l) => l.reason)).toEqual(["unkeyed_no_resend"]);
    // Definite non-acceptance may still be retried in unkeyed mode.
    const c = await fresh("unkeyed");
    await claim(c);
    expect(await rec(c, 1, "queued")).toMatchObject({ state: "queued", attemptNo: 2 });
  });

  test("keyed 409 key_conflict: sending(n) -> unknown(n), uncertain", async () => {
    const d = await fresh("keyed");
    await claim(d);
    expect(await rec(d, 1, "unknown", { detail: "409 key_conflict" })).toMatchObject({
      applied: true,
      state: "unknown",
      attemptNo: 1,
    });
    expect(await state(d)).toMatchObject({ uncertain: true });
  });

  test("unknown(n) -> accepted(n) on the worker's late 2xx", async () => {
    const d = await fresh("unkeyed");
    await claim(d);
    await rec(d, 1, "unknown", { ambiguous: true });
    expect(await rec(d, 1, "accepted", { providerMessageId: "late" })).toEqual({
      applied: true,
      state: "accepted",
      attemptNo: 1,
      reason: null,
    });
  });

  test("unknown(n) -> accepted(n) when a correlated receipt arrives", async () => {
    const d = await fresh("unkeyed");
    await claim(d);
    await rec(d, 1, "unknown", { ambiguous: true });
    expect(await receipt(d, "sent")).toBe("applied");
    expect(await state(d)).toMatchObject({ state: "accepted", no: 1, outcome: "sent" });
    expect((await readDelivery(db.app, d.id))!.providerMessageId).toBe(`pm-${d.id}`);
  });

  test("a write for an older attempt_no is rejected and logged (stale worker lost its lease)", async () => {
    const d = await fresh("keyed");
    await claim(d, past());
    const reaped = await reapExpiredLeases(db.app, { now: new Date() });
    expect(reaped.find((r) => r.deliveryId === d.id)).toMatchObject({
      state: "queued",
      attemptNo: 2,
    });
    expect(await rec(d, 1, "accepted", { providerMessageId: "stale" })).toEqual({
      applied: false,
      state: "queued",
      attemptNo: 2,
      reason: "stale_attempt",
    });
    const l = await log(d);
    expect(l.at(-1)).toMatchObject({
      applied: false,
      reason: "stale_attempt",
      requested_attempt_no: 1,
      current_attempt_no: 2,
      source: "worker",
    });
    expect((await readDelivery(db.app, d.id))!.providerMessageId).toBeNull();
  });

  test("a write for a future attempt_no is rejected and logged", async () => {
    const d = await fresh();
    await claim(d);
    expect(await rec(d, 2, "accepted")).toMatchObject({ applied: false, reason: "future_attempt" });
    expect((await log(d)).map((l) => l.reason)).toEqual(["future_attempt"]);
  });

  test("a move to unknown when an outcome exists becomes accepted", async () => {
    const d = await fresh("unkeyed");
    await claim(d);
    expect(await receipt(d, "delivered")).toBe("applied"); // early receipt while sending
    expect(await rec(d, 1, "unknown", { ambiguous: true })).toEqual({
      applied: true,
      state: "accepted",
      attemptNo: 1,
      reason: "outcome_exists",
    });
  });

  test("forward only: terminal states do not move, queued cannot skip sending", async () => {
    const acc = await fresh();
    await claim(acc);
    await rec(acc, 1, "accepted");
    expect(await rec(acc, 1, "failed")).toMatchObject({
      applied: false,
      state: "accepted",
      reason: "invalid_transition",
    });
    expect(await rec(acc, 1, "accepted")).toMatchObject({ applied: false, reason: "repeat" });
    expect(await rec(acc, 1, "queued")).toMatchObject({
      applied: false,
      reason: "invalid_transition",
    });

    const fail = await fresh();
    await claim(fail);
    await rec(fail, 1, "failed");
    expect(await rec(fail, 1, "accepted")).toMatchObject({
      applied: false,
      state: "failed",
      reason: "invalid_transition",
    });

    const q = await fresh();
    expect(await rec(q, 1, "accepted")).toMatchObject({
      applied: false,
      state: "queued",
      reason: "invalid_transition",
    });
    expect(await rec(q, 1, "unknown")).toMatchObject({
      applied: false,
      reason: "invalid_transition",
    });

    const unk = await fresh("unkeyed");
    await claim(unk);
    await rec(unk, 1, "unknown", { ambiguous: true });
    expect(await rec(unk, 1, "failed")).toMatchObject({
      applied: false,
      state: "unknown",
      reason: "invalid_transition",
    });
    expect(await rec(unk, 1, "queued")).toMatchObject({
      applied: false,
      reason: "invalid_transition",
    });

    for (const d of [acc, fail, q, unk]) {
      expect((await log(d)).every((l) => !l.applied)).toBe(true);
    }
  });

  test("uncertain: a definite reject after an ambiguous attempt is unknown, never failed", async () => {
    const d = await fresh("keyed");
    await claim(d);
    await rec(d, 1, "queued", { ambiguous: true }); // 500: maybe accepted
    await claim(d);
    expect(await rec(d, 2, "failed")).toEqual({
      applied: true,
      state: "unknown",
      attemptNo: 2,
      reason: "uncertain_not_failed",
    });
  });

  test("uncertain: definite non-acceptance with no attempts left after an ambiguous attempt is unknown", async () => {
    const d = await fresh("keyed", 2);
    await claim(d);
    await rec(d, 1, "queued", { ambiguous: true });
    await claim(d);
    expect(await rec(d, 2, "queued")).toMatchObject({
      state: "unknown",
      attemptNo: 2,
      reason: "attempts_exhausted",
    });
  });

  test("keyed: ambiguous result with no attempts left is unknown(n), or accepted with an outcome", async () => {
    const a = await fresh("keyed", 1);
    await claim(a);
    expect(await rec(a, 1, "queued", { ambiguous: true })).toEqual({
      applied: true,
      state: "unknown",
      attemptNo: 1,
      reason: "attempts_exhausted",
    });
    const b = await fresh("keyed", 1);
    await claim(b);
    await receipt(b, "sent");
    expect(await rec(b, 1, "queued", { ambiguous: true })).toMatchObject({
      state: "accepted",
      reason: "outcome_exists",
    });
  });
  test("with an outcome, every worker result for sending(n) ends accepted(n): no retry, unknown or failed", async () => {
    const cases: [string, AttemptState, boolean, number][] = [
      ["2xx", "accepted", false, 5],
      ["400", "failed", false, 5],
      ["409", "unknown", false, 5],
      ["429/503", "queued", false, 5],
      ["429/503 at the attempt limit", "queued", false, 1],
      ["500 / timeout", "queued", true, 5],
      ["500 / timeout at the attempt limit", "queued", true, 1],
    ];
    for (const mode of ["keyed", "unkeyed"] as const) {
      for (const [what, toState, ambiguous, maxAttempts] of cases) {
        const d = await fresh(mode, maxAttempts);
        await claim(d);
        expect(await receipt(d, "sent")).toBe("applied");
        const r = await rec(d, 1, toState, { ambiguous });
        expect(r, `${mode} ${what}`).toMatchObject({
          applied: true,
          state: "accepted",
          attemptNo: 1,
        });
      }
      const reaped = await fresh(mode);
      await claim(reaped, past());
      await receipt(reaped, "delivered");
      const rr = await reapExpiredLeases(db.app, { now: new Date() });
      expect(
        rr.find((x) => x.deliveryId === reaped.id),
        `${mode} reaped`,
      ).toMatchObject({
        state: "accepted",
        attemptNo: 1,
      });
    }
  });
});

describe("receipts", () => {
  test("sent then terminal are applied; the same receipt id again is a duplicate (counted, not applied)", async () => {
    const d = await fresh();
    await claim(d);
    await rec(d, 1, "accepted");
    expect(await receipt(d, "sent", "rx-1")).toBe("applied");
    expect(await receipt(d, "delivered", "rx-2")).toBe("applied");
    expect(await receipt(d, "delivered", "rx-2")).toBe("duplicate");
    expect(await receipt(d, "delivered", "rx-2")).toBe("duplicate");
    expect(await state(d)).toMatchObject({ outcome: "delivered" });
    const [row] = await db.app<{ result: string; duplicate_count: number }[]>`
      select result, duplicate_count from receipts_log where channel = 'sms' and receipt_id = 'rx-2'`;
    expect(row).toEqual({ result: "applied", duplicate_count: 2 });
  });

  test("receipt ids are scoped per channel", async () => {
    const d = await fresh();
    await claim(d);
    await rec(d, 1, "accepted");
    expect(await receipt(d, "sent", "same-id")).toBe("applied");
    // Same id from the email provider: not a duplicate; the key is not an email delivery: orphan.
    expect(await receipt(d, "sent", "same-id", "email")).toBe("orphan");
  });

  test("a lower sequence after a higher one is stale", async () => {
    const d = await fresh();
    await claim(d);
    await rec(d, 1, "accepted");
    expect(await receipt(d, "failed")).toBe("applied");
    expect(await receipt(d, "sent")).toBe("stale");
    expect(await state(d)).toMatchObject({ outcome: "failed" });
  });

  test("the first terminal wins; a contradictory terminal is logged, not applied", async () => {
    const d = await fresh();
    await claim(d);
    await rec(d, 1, "accepted");
    expect(await receipt(d, "delivered", "t-1")).toBe("applied");
    expect(await receipt(d, "failed", "t-2")).toBe("contradictory");
    expect(await receipt(d, "delivered", "t-3")).toBe("duplicate");
    expect(await state(d)).toMatchObject({ outcome: "delivered" });
    const rows = await db.app<{ receipt_id: string; result: string }[]>`
      select receipt_id, result from receipts_log where receipt_id in ('t-1', 't-2', 't-3') order by 1`;
    expect(rows.map((r) => r.result)).toEqual(["applied", "contradictory", "duplicate"]);
  });

  test("a receipt whose key matches no delivery is an orphan, and logged", async () => {
    const d = { id: 0, alertId: "", key: "f".repeat(64) };
    expect(await receipt(d, "delivered", "orphan-1")).toBe("orphan");
    const [row] = await db.app<{ result: string; delivery_id: number | null }[]>`
      select result, delivery_id from receipts_log where receipt_id = 'orphan-1'`;
    expect(row).toEqual({ result: "orphan", delivery_id: null });
  });

  test("a receipt before the worker records accepted is applied; the attempt follows its own rules", async () => {
    const d = await fresh();
    await claim(d);
    expect(await receipt(d, "delivered")).toBe("applied");
    expect(await state(d)).toMatchObject({ state: "sending", outcome: "delivered" });
    expect(await rec(d, 1, "accepted", { providerMessageId: "pm" })).toMatchObject({
      applied: true,
      state: "accepted",
      reason: null,
    });
    expect(await state(d)).toMatchObject({ state: "accepted", outcome: "delivered" });
  });

  test("receipt sequence must match its status", async () => {
    const d = await fresh();
    const bad = applyReceipt(db.app, {
      receiptId: "bad-seq",
      providerMessageId: "pm",
      clientReference: d.key,
      channel: "sms",
      status: "sent",
      sequence: 2,
      occurredAt: new Date().toISOString(),
      // Deliberately outside the contract: the database CHECK must refuse it on its own.
    } as unknown as Receipt);
    await expect(bad).rejects.toMatchObject({ code: "23514" });
  });

  // A receipt that arrives while the attempt is still sending proves acceptance; whatever ends the
  // attempt later must keep the receipt's providerMessageId (migration 0006).
  test("receipt during sending, then an ambiguous worker result: accepted with the receipt's providerMessageId", async () => {
    const d = await fresh("keyed");
    await claim(d);
    expect(await receipt(d, "sent")).toBe("applied");
    const r = await rec(d, 1, "queued", { ambiguous: true });
    expect(r).toMatchObject({ applied: true, state: "accepted", reason: "outcome_exists" });
    expect((await readDelivery(db.app, d.id))!.providerMessageId).toBe(`pm-${d.id}`);
  });

  test("receipt during sending, then a reaped lease: accepted with the receipt's providerMessageId", async () => {
    const d = await fresh("unkeyed");
    await claim(d, past());
    expect(await receipt(d, "delivered")).toBe("applied");
    const reaped = await reapExpiredLeases(db.app, { now: new Date() });
    expect(reaped.find((x) => x.deliveryId === d.id)).toMatchObject({ state: "accepted" });
    expect((await readDelivery(db.app, d.id))!.providerMessageId).toBe(`pm-${d.id}`);
  });

  test("the worker's own providerMessageId wins over the receipt's", async () => {
    const d = await fresh("keyed");
    await claim(d);
    await receipt(d, "sent");
    await rec(d, 1, "accepted", { providerMessageId: "pm-from-202" });
    expect((await readDelivery(db.app, d.id))!.providerMessageId).toBe("pm-from-202");
  });
});

describe("unreachable list", () => {
  const listed = async (d: D) =>
    (await listUnreachable(db.app, { alertId: d.alertId, afterId: 0, limit: 10 })).map((u) => ({
      id: u.deliveryId,
      attemptState: u.attemptState,
      outcomeState: u.outcomeState,
    }));

  test("lists a provider-accepted delivery whose terminal receipt is failed", async () => {
    const d = await fresh();
    await claim(d);
    await rec(d, 1, "accepted", { providerMessageId: `pm-${d.id}` });
    expect(await listed(d)).toEqual([]);
    expect(await receipt(d, "failed")).toBe("applied");
    expect(await listed(d)).toEqual([
      { id: d.id, attemptState: "accepted", outcomeState: "failed" },
    ]);
  });

  test("lists a failed receipt that arrives before the worker records accepted", async () => {
    const d = await fresh();
    await claim(d);
    expect(await receipt(d, "failed")).toBe("applied");
    expect(await listed(d)).toEqual([
      { id: d.id, attemptState: "sending", outcomeState: "failed" },
    ]);
  });

  test("lists failed and unknown attempts, not delivered or sent ones", async () => {
    const failed = await fresh();
    await claim(failed);
    await rec(failed, 1, "failed");
    expect(await listed(failed)).toEqual([
      { id: failed.id, attemptState: "failed", outcomeState: null },
    ]);
    const delivered = await fresh();
    await claim(delivered);
    await rec(delivered, 1, "accepted", { providerMessageId: `pm-${delivered.id}` });
    expect(await receipt(delivered, "sent")).toBe("applied");
    expect(await listed(delivered)).toEqual([]);
    expect(await receipt(delivered, "delivered")).toBe("applied");
    expect(await listed(delivered)).toEqual([]);
  });
});

describe("lease reaper", () => {
  test("keyed: sending past its lease -> queued(n+1) in a new outbox batch; live leases untouched", async () => {
    const { alertId, deliveryIds } = await alertWithDeliveries(db, { mode: "keyed" });
    const a = { id: deliveryIds[0]!, key: "", alertId };
    await claim(a, past());
    const live = await fresh("keyed");
    await claim(live, soon());
    const before = (await readDelivery(db.app, a.id))!.batchId;
    const reaped = await reapExpiredLeases(db.app, { now: new Date() });
    const mine = reaped.find((r) => r.deliveryId === a.id);
    expect(mine).toMatchObject({ fromAttemptNo: 1, state: "queued", attemptNo: 2 });
    expect(reaped.find((r) => r.deliveryId === live.id)).toBeUndefined();
    expect(mine!.batchId).not.toBe(before);
    const [batch] = await db.app<
      { origin: string; delivery_count: number; published_at: Date | null }[]
    >`
      select origin, delivery_count, published_at from batches where id = ${mine!.batchId}`;
    expect(batch).toEqual({ origin: "reaper", delivery_count: 1, published_at: null });
    expect(await state(a as D)).toMatchObject({ state: "queued", no: 2, uncertain: true });
    // The worker that picks up the new batch claims attempt 2.
    const claimed = await claimBatchDeliveries(db.app, {
      batchId: mine!.batchId,
      leaseUntil: soon(),
    });
    expect(claimed).toMatchObject([
      { deliveryId: a.id, attemptNo: 2, mode: "keyed", recipient: "+999000000000" },
    ]);
  });

  test("unkeyed: sending past its lease -> unknown(n), no new batch", async () => {
    const d = await fresh("unkeyed");
    await claim(d, past());
    const batchesBefore = await countBatches();
    const reaped = await reapExpiredLeases(db.app, { now: new Date() });
    expect(reaped.find((r) => r.deliveryId === d.id)).toMatchObject({
      state: "unknown",
      attemptNo: 1,
    });
    const batchesAfter = await countBatches();
    expect(batchesAfter).toBe(batchesBefore);
    expect((await log(d)).at(-1)).toMatchObject({ source: "reaper", reason: "unkeyed_no_resend" });
  });

  test("keyed: a reaped lease with no attempts left is unknown(n); with an outcome it is accepted", async () => {
    const a = await fresh("keyed", 1);
    await claim(a, past());
    const b = await fresh("keyed", 1);
    await claim(b, past());
    await receipt(b, "sent");
    const reaped = await reapExpiredLeases(db.app, { now: new Date() });
    expect(reaped.find((r) => r.deliveryId === a.id)).toMatchObject({
      state: "unknown",
      attemptNo: 1,
    });
    expect(reaped.find((r) => r.deliveryId === b.id)).toMatchObject({
      state: "accepted",
      attemptNo: 1,
    });
  });

  test("a delivery another transaction holds is skipped", async () => {
    const d = await fresh("keyed");
    await claim(d, past());
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.owner.begin(async (tx) => {
      await tx`select id from deliveries where id = ${d.id} for update`;
      locked();
      await held;
    });
    await isLocked;
    const reaped = await reapExpiredLeases(db.app, { now: new Date() });
    expect(reaped.find((r) => r.deliveryId === d.id)).toBeUndefined();
    release();
    await holder;
    const again = await reapExpiredLeases(db.app, { now: new Date() });
    expect(again.find((r) => r.deliveryId === d.id)).toMatchObject({ state: "queued" });
  });
});

describe("outbox", () => {
  let odb: TestDb;
  beforeAll(async () => {
    odb = await pg.freshDb({ appMax: 20 });
    await insertResidents(
      odb.owner,
      Array.from({ length: 60 }, (_, i) => ({ lon: 4.01 + i * 0.001, lat: 51.05 })),
    );
  });

  test("concurrent claimers never get the same batch (SKIP LOCKED)", async () => {
    await alertWithDeliveries(odb, { batchSize: 1 }); // 60 batches
    const claimed: number[] = [];
    const lease = soon();
    await Promise.all(
      Array.from({ length: 8 }, async (_, w) => {
        for (;;) {
          const got = await claimBatches(odb.app, { owner: `d${w}`, limit: 3, leaseUntil: lease });
          if (got.length === 0) return;
          claimed.push(...got.map((b) => b.id));
        }
      }),
    );
    expect(claimed).toHaveLength(60);
    expect(new Set(claimed).size).toBe(60);
  });

  test("a claimer blocked mid-transaction does not share its rows; a published batch is not claimed again", async () => {
    await odb.owner`update batches set published_at = now()`;
    await alertWithDeliveries(odb, { batchSize: 10 }); // 6 batches
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let gotA!: (ids: number[]) => void;
    const aIds = new Promise<number[]>((r) => (gotA = r));
    const a = odb.app.begin(async (tx) => {
      const rows = await claimBatches(tx, { owner: "a", limit: 3, leaseUntil: soon() });
      gotA(rows.map((r) => r.id));
      await held;
    });
    const first = await aIds;
    const b = await claimBatches(odb.app, { owner: "b", limit: 10, leaseUntil: soon() });
    expect(first).toHaveLength(3);
    expect(b).toHaveLength(3);
    expect(b.some((x) => first.includes(x.id))).toBe(false);
    release();
    await a;
    for (const x of b)
      expect(await markBatchPublished(odb.app, { batchId: x.id, owner: "b" })).toBe(true);
    expect(
      await claimBatches(odb.app, { owner: "c", limit: 10, leaseUntil: soon(), now: farFuture() }),
    ).toHaveLength(3);
  });

  test("an expired lease is re-claimable; the old owner can no longer mark it published", async () => {
    await odb.owner`update batches set published_at = now()`;
    await alertWithDeliveries(odb, { batchSize: 60 }); // 1 batch
    const [b1] = await claimBatches(odb.app, { owner: "old", limit: 1, leaseUntil: soon() });
    expect(b1).toBeDefined();
    expect(await claimBatches(odb.app, { owner: "new", limit: 1, leaseUntil: soon() })).toEqual([]);
    const later = new Date(Date.now() + 120_000);
    const [b2] = await claimBatches(odb.app, {
      owner: "new",
      limit: 1,
      leaseUntil: new Date(later.getTime() + 60_000),
      now: later,
    });
    expect(b2?.id).toBe(b1!.id);
    expect(b2?.leaseOwner).toBe("new");
    expect(await markBatchPublished(odb.app, { batchId: b1!.id, owner: "old" })).toBe(false);
    expect(await markBatchPublished(odb.app, { batchId: b1!.id, owner: "new" })).toBe(true);
    expect(await markBatchPublished(odb.app, { batchId: b1!.id, owner: "new" })).toBe(true); // idempotent
    expect(
      await claimBatches(odb.app, { owner: "x", limit: 1, leaseUntil: soon(), now: farFuture() }),
    ).toEqual([]);
  });
});
