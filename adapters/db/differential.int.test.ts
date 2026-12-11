// Differential properties: the SQL rules (record_attempt, reap_expired_leases, apply_receipt)
// against the pure TS reference (core/attempt.ts nextAttempt, core/outcome.ts applyReceipt).
// Each run puts one delivery row in a generated state as the owner, calls the function as af_app
// and rolls back, so runs are independent and counters are untouched.
//
// numRuns: 400 for attempts (each run is one transaction with 4-6 statements, about 3 ms), 200 for
// receipt sequences (up to 6 receipts per run). Fixed seeds so a failure replays.
import fc from "fast-check";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import type { Receipt } from "../../contracts/fake-provider.ts";
import {
  nextAttempt,
  type AttemptEvent,
  type AttemptState,
  type ProviderMode,
} from "../../core/attempt.ts";
import { applyReceipt as coreApplyReceipt, initialOutcome } from "../../core/outcome.ts";
import type { ProviderClass } from "../../core/provider-result.ts";
import type { Queryable } from "./client.ts";
import { alertWithDeliveries, insertResidents } from "./fixtures.ts";
import { applyReceipt, readDelivery, reapExpiredLeases, recordAttempt } from "./repo.ts";
import { startPostgres, type TestDb, type TestPostgres } from "./testing.ts";

let pg: TestPostgres;
let db: TestDb;
let deliveryId: number;
let deliveryKey: string;
let alertId: string;
beforeAll(async () => {
  pg = await startPostgres();
  db = await pg.freshDb();
  await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05 }]);
  const a = await alertWithDeliveries(db);
  alertId = a.alertId;
  deliveryId = a.deliveryIds[0]!;
  deliveryKey = (await readDelivery(db.app, deliveryId))!.deliveryKey;
});
afterAll(async () => {
  await pg?.stop();
});

class Rollback extends Error {}

/** Runs `f` in an owner transaction that is always rolled back; returns what `f` returned. */
async function rolledBack<T>(f: (tx: Queryable) => Promise<T>): Promise<T> {
  let out: { v: T } | undefined;
  try {
    await db.owner.begin(async (tx) => {
      out = { v: await f(tx) };
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return out!.v;
}

const BASE_MS = Date.UTC(2030, 0, 1);

const Case = fc
  .record({
    mode: fc.constantFrom<ProviderMode>("keyed", "unkeyed"),
    maxAttempts: fc.integer({ min: 1, max: 4 }),
    hasOutcome: fc.boolean(),
    status: fc.constantFrom("queued", "sending", "accepted", "failed", "unknown"),
    no: fc.integer({ min: 1, max: 4 }),
    uncertain: fc.boolean(),
    leaseOffsetMs: fc.integer({ min: -5_000, max: 5_000 }),
    event: fc.constantFrom("claim", "provider_result", "lease_expired", "receipt_correlated"),
    noDelta: fc.constantFrom(-1, 0, 0, 0, 1),
    result: fc.constantFrom<ProviderClass>(
      "accepted",
      "definite_reject",
      "mode_mismatch",
      "retryable",
      "ambiguous",
      "key_conflict",
    ),
    nowOffsetMs: fc.integer({ min: -5_000, max: 5_000 }),
    nowAtLease: fc.boolean(),
  })
  .map(({ nowAtLease, ...c }) => ({
    ...c,
    no: Math.min(c.no, c.maxAttempts),
    // Half the runs reap exactly at the lease boundary.
    nowOffsetMs: nowAtLease ? c.leaseOffsetMs : c.nowOffsetMs,
  }));
type Case = typeof Case extends fc.Arbitrary<infer T> ? T : never;

function coreState(c: Case): AttemptState {
  const leaseUntilMs = BASE_MS + c.leaseOffsetMs;
  switch (c.status) {
    case "queued":
      return { status: "queued", attemptNo: c.no, uncertain: c.uncertain };
    case "sending":
      return { status: "sending", attemptNo: c.no, uncertain: c.uncertain, leaseUntilMs };
    case "accepted":
      return { status: "accepted", attemptNo: c.no };
    case "failed":
      return { status: "failed", attemptNo: c.no, reason: "rejected" };
    default:
      return { status: "unknown", attemptNo: c.no };
  }
}

function coreEvent(c: Case): AttemptEvent {
  const attemptNo = Math.max(1, c.no + c.noDelta);
  switch (c.event) {
    case "claim":
      return { type: "claim", attemptNo, leaseUntilMs: BASE_MS + 60_000 };
    case "provider_result":
      return { type: "provider_result", attemptNo, result: c.result };
    case "lease_expired":
      // The reaper always acts on the current attempt.
      return { type: "lease_expired", attemptNo: c.no };
    default:
      return { type: "receipt_correlated" };
  }
}

const TO_STATE = {
  accepted: { toState: "accepted", ambiguous: false },
  definite_reject: { toState: "failed", ambiguous: false },
  retryable: { toState: "queued", ambiguous: false },
  mode_mismatch: { toState: "queued", ambiguous: false },
  ambiguous: { toState: "queued", ambiguous: true },
  key_conflict: { toState: "unknown", ambiguous: false },
} as const;

type Row = { state: string; no: number; uncertain: boolean; logs: number };

test("record_attempt, the reaper and receipt correlation agree with core nextAttempt", async () => {
  await fc.assert(
    fc.asyncProperty(Case, async (c) => {
      const state = coreState(c);
      const event = coreEvent(c);
      const uncertainCol =
        c.status === "unknown" ? true : c.status === "failed" ? false : c.uncertain;
      const nowMs = BASE_MS + c.nowOffsetMs;
      const expected = nextAttempt(state, event, {
        mode: c.mode,
        maxAttempts: c.maxAttempts,
        nowMs,
        hasOutcome: c.hasOutcome,
      });

      const actual = await rolledBack(async (tx): Promise<Row & { reaped: number }> => {
        await tx`update alert_channels set mode = ${c.mode}, max_attempts = ${c.maxAttempts}
                  where alert_id = ${alertId}`;
        await tx`
          update deliveries set
            attempt_state = ${c.status}::attempt_state, attempt_no = ${c.no},
            attempt_uncertain = ${uncertainCol},
            attempt_lease_until = ${c.status === "sending" ? new Date(BASE_MS + c.leaseOffsetMs) : null},
            outcome_state = ${c.hasOutcome ? "sent" : null}, outcome_sequence = ${c.hasOutcome ? 1 : null}
          where id = ${deliveryId}`;
        await tx`set local role af_app`;
        let reaped = 0;
        if (event.type === "claim") {
          await recordAttempt(tx, {
            deliveryId,
            attemptNo: event.attemptNo,
            toState: "sending",
            leaseUntil: new Date(event.leaseUntilMs),
          });
        } else if (event.type === "provider_result") {
          await recordAttempt(tx, {
            deliveryId,
            attemptNo: event.attemptNo,
            ...TO_STATE[event.result],
          });
        } else if (event.type === "lease_expired") {
          const r = await reapExpiredLeases(tx, { now: new Date(nowMs) });
          reaped = r.filter((x) => x.deliveryId === deliveryId).length;
        } else {
          await applyReceipt(tx, {
            receiptId: "diff-1",
            providerMessageId: "pm-diff",
            clientReference: deliveryKey,
            channel: "sms",
            status: "delivered",
            sequence: 2,
            occurredAt: new Date(BASE_MS).toISOString(),
          } as Receipt);
        }
        const [row] = await tx<Row[]>`
          select attempt_state::text as state, attempt_no as no, attempt_uncertain as uncertain,
                 (select count(*) from attempt_log where delivery_id = ${deliveryId})::int8 as logs
            from deliveries where id = ${deliveryId}`;
        return { ...row!, reaped };
      });

      const ctx = { c, event, expected };
      const want = expected.ok ? expected.value : state;
      expect({ state: actual.state, no: actual.no }, JSON.stringify(ctx)).toEqual({
        state: want.status,
        no: want.attemptNo,
      });
      if (want.status === "queued" || want.status === "sending")
        expect(actual.uncertain, JSON.stringify(ctx)).toBe(want.uncertain);
      // Never failed while uncertain; unknown always is.
      if (actual.state === "failed") expect(actual.uncertain, JSON.stringify(ctx)).toBe(false);
      if (actual.state === "unknown") expect(actual.uncertain, JSON.stringify(ctx)).toBe(true);
      // A rejected worker write is logged, never silent.
      if (!expected.ok && (event.type === "claim" || event.type === "provider_result"))
        expect(actual.logs, JSON.stringify(ctx)).toBe(1);
      if (event.type === "lease_expired")
        expect(actual.reaped, JSON.stringify(ctx)).toBe(expected.ok ? 1 : 0);
    }),
    { numRuns: 400, seed: 20261212 },
  );
});

const ReceiptArb = fc.record({
  receiptId: fc.constantFrom("a", "b", "c", "d"),
  status: fc.constantFrom("sent", "delivered", "failed"),
});

test("apply_receipt agrees with core applyReceipt on any receipt sequence", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(ReceiptArb, { minLength: 1, maxLength: 6 }), async (rs) => {
      let model = initialOutcome;
      const want: string[] = [];
      for (const r of rs) {
        const input =
          r.status === "sent"
            ? { receiptId: r.receiptId, status: "sent" as const, sequence: 1 as const }
            : { receiptId: r.receiptId, status: r.status, sequence: 2 as const };
        const step = coreApplyReceipt(model, input);
        model = step.state;
        want.push(step.result);
      }
      const got = await rolledBack(async (tx) => {
        await tx`set local role af_app`;
        const results: string[] = [];
        for (const r of rs) {
          results.push(
            await applyReceipt(tx, {
              receiptId: r.receiptId,
              providerMessageId: "pm-diff",
              clientReference: deliveryKey,
              channel: "sms",
              status: r.status,
              sequence: r.status === "sent" ? 1 : 2,
              occurredAt: new Date(BASE_MS).toISOString(),
            } as Receipt),
          );
        }
        const [row] = await tx<{ status: string | null; seq: number | null }[]>`
          select outcome_state::text as status, outcome_sequence as seq
            from deliveries where id = ${deliveryId}`;
        return { results, row: row! };
      });
      expect(got.results, JSON.stringify(rs)).toEqual(want);
      expect(got.row, JSON.stringify(rs)).toEqual({
        status: model.status,
        seq: model.status === null ? null : model.sequence,
      });
    }),
    { numRuns: 200, seed: 20261213 },
  );
});
