// Property: whatever order receipts, worker attempt writes and lease reaping hit the database
// in (fc.scheduler releases them one at a time in a random order while earlier calls are still in
// flight, so they also run concurrently), every delivery ends with the provider's authoritative
// terminal status as its outcome, its attempt converges (keyed: accepted; unkeyed: accepted when
// a worker's 2xx was recorded or a receipt arrived, else unknown; never failed, queued or
// sending), and the sharded counters equal a recount from the rows.
//
// numRuns = 150 (not the default 100 for pure properties, and not 1000): each run creates an alert,
// fans out 4 deliveries and makes 30-60 real round trips to PostgreSQL, about 50-100 ms per run.
// 150 runs keep this file near 15 s while covering both modes, every worker result, missing,
// duplicated and reordered receipts, and 0-2 reaper passes that steal live leases.
import fc from "fast-check";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import type { ProviderMode } from "../../contracts/fake-provider.ts";
import { alertWithDeliveries, insertResidentsInSquare, recount } from "./fixtures.ts";
import {
  applyReceipt,
  claimDelivery,
  readDelivery,
  reapExpiredLeases,
  recordAttempt,
  type Delivery,
} from "./repo.ts";
import { startPostgres, type TestDb, type TestPostgres } from "./testing.ts";

const DELIVERIES = 4;
const SEED = 20261211;
const NUM_RUNS = 150;

let pg: TestPostgres;
let db: TestDb;
beforeAll(async () => {
  pg = await startPostgres();
  db = await pg.freshDb({ appMax: 16 });
  await insertResidentsInSquare(db.owner, DELIVERIES);
});
afterAll(async () => {
  await pg?.stop();
});

/** What the worker sees from the provider for the first attempt. The provider accepts every delivery. */
const WorkerResult = fc.constantFrom(
  "ok", // 202
  "ambiguous", // 500 or timeout after acceptance
  "rejected_then_ok", // 429/503 (not accepted), retry gets 202
  "crash", // killed between the provider's 2xx and record_attempt
);
type WorkerResult = "ok" | "ambiguous" | "rejected_then_ok" | "crash";

const DeliveryScript = fc.record({
  worker: WorkerResult,
  terminal: fc.constantFrom("delivered", "failed", null),
  duplicateSent: fc.boolean(),
  duplicateTerminal: fc.boolean(),
});
type DeliveryScript = {
  worker: WorkerResult;
  terminal: "delivered" | "failed" | null;
  duplicateSent: boolean;
  duplicateTerminal: boolean;
};

const Scenario = fc.record({
  mode: fc.constantFrom<ProviderMode>("keyed", "unkeyed"),
  deliveries: fc.array(DeliveryScript, { minLength: DELIVERIES, maxLength: DELIVERIES }),
  reaperPasses: fc.integer({ min: 0, max: 2 }),
});

const lease = () => new Date(Date.now() + 60_000);
const farFuture = () => new Date(Date.now() + 3_600_000);

test("receipts, attempt writes and reaping in any order converge to the provider's outcome", async () => {
  let run = 0;
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), Scenario, async (s, sc) => {
      run++;
      const { deliveryIds } = await alertWithDeliveries(db, {
        mode: sc.mode,
        maxAttempts: 10,
      });
      expect(deliveryIds).toHaveLength(DELIVERIES);
      const rows = await Promise.all(deliveryIds.map((id) => readDelivery(db.app, id)));
      const step = (label: string) => s.schedule(Promise.resolve(label), label);
      const workerAccepted = new Set<number>();
      const accept = async (id: number, attemptNo: number, w: string) => {
        const r = await recordAttempt(db.app, {
          deliveryId: id,
          attemptNo,
          toState: "accepted",
          providerMessageId: `pm-${id}`,
          worker: w,
        });
        if (r.applied && r.state === "accepted") workerAccepted.add(id);
      };

      const worker = async (d: Delivery, script: DeliveryScript, w: string) => {
        await step(`${w} claim`);
        const c = await claimDelivery(db.app, { deliveryId: d.id, leaseUntil: lease(), worker: w });
        if (!c.applied) return;
        await step(`${w} record ${script.worker}`);
        let retry: number | undefined;
        switch (script.worker) {
          case "ok":
            await accept(d.id, c.attemptNo, w);
            return;
          case "crash":
            return;
          case "rejected_then_ok":
          case "ambiguous": {
            const ambiguous = script.worker === "ambiguous";
            const r = await recordAttempt(db.app, {
              deliveryId: d.id,
              attemptNo: c.attemptNo,
              toState: sc.mode === "unkeyed" && ambiguous ? "unknown" : "queued",
              ambiguous,
              worker: w,
            });
            if (r.state !== "queued") return;
            retry = r.attemptNo;
            break;
          }
        }
        if (retry === undefined) return;
        await step(`${w} reclaim`);
        const c2 = await claimDelivery(db.app, {
          deliveryId: d.id,
          leaseUntil: lease(),
          worker: w,
        });
        if (!c2.applied) return;
        await step(`${w} record retry`);
        // Keyed retry of an accepted key: 200 replayed. After a 429: 202.
        await accept(d.id, c2.attemptNo, w);
      };

      const receipts = (d: Delivery, script: DeliveryScript) => {
        if (script.terminal === null) return [];
        const base = {
          providerMessageId: `pm-${d.id}`,
          clientReference: d.deliveryKey,
          channel: d.channel,
          occurredAt: new Date().toISOString(),
        };
        const sent = {
          ...base,
          receiptId: `${d.id}-1`,
          status: "sent" as const,
          sequence: 1 as const,
        };
        const term = {
          ...base,
          receiptId: `${d.id}-2`,
          status: script.terminal,
          sequence: 2 as const,
        };
        const list = [sent, term];
        if (script.duplicateSent) list.push(sent);
        if (script.duplicateTerminal) list.push(term);
        return list;
      };

      const tasks: Promise<unknown>[] = [];
      rows.forEach((d, i) => {
        const script = sc.deliveries[i]!;
        tasks.push(worker(d!, script, `w${i}`));
        for (const r of receipts(d!, script)) {
          tasks.push(
            step(`receipt ${r.receiptId} ${r.status}`).then(() => applyReceipt(db.app, r)),
          );
        }
      });
      for (let i = 0; i < sc.reaperPasses; i++) {
        // A reaper whose clock is past every lease: it steals leases from live workers.
        tasks.push(step(`reaper ${i}`).then(() => reapExpiredLeases(db.app, { now: farFuture() })));
      }
      await s.waitFor(Promise.all(tasks));

      // Settle: the reaper resolves crashed workers; a later worker finishes re-queued keyed
      // deliveries (the provider replays the key).
      await reapExpiredLeases(db.app, { now: farFuture() });
      for (const id of deliveryIds) {
        const d = (await readDelivery(db.app, id))!;
        if (d.attemptState !== "queued") continue;
        const c = await claimDelivery(db.app, {
          deliveryId: id,
          leaseUntil: lease(),
          worker: "late",
        });
        await accept(id, c.attemptNo, "late");
      }

      const final = await Promise.all(deliveryIds.map((id) => readDelivery(db.app, id)));
      final.forEach((d, i) => {
        const script = sc.deliveries[i]!;
        const ctx = `${s.report().length} steps, delivery ${i}: ${JSON.stringify(script)}`;
        expect(d!.outcomeState, ctx).toBe(script.terminal);
        // Unkeyed: only a recorded 2xx or a receipt proves acceptance; without one it stays unknown.
        const expected =
          sc.mode === "keyed" || script.terminal !== null || workerAccepted.has(d!.id)
            ? "accepted"
            : "unknown";
        expect(d!.attemptState, ctx).toBe(expected);
      });
      const rc = await recount(db.owner);
      expect(rc.counters).toEqual(rc.rows);
    }),
    { numRuns: NUM_RUNS, seed: SEED, endOnFailure: true },
  );
  expect(run).toBeGreaterThanOrEqual(NUM_RUNS);
});
