// The batch handler against the real database functions, with a stub provider and quota:
// mode safety (startup check, batch check, per-delivery guard, a provider that refuses the mode)
// and the per-delivery claim (a crash mid-batch leaves only the send in flight in `sending`).
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import type { Channel } from "../../contracts/alerts.ts";
import type { ProviderMode } from "../../contracts/fake-provider.ts";
import { createProviderClient, type ProviderClient } from "../../adapters/provider/client.ts";
import { createFakeProvider } from "../fake-provider/app.ts";
import type { Quota } from "../../adapters/quota/token-bucket.ts";
import { alertWithDeliveries, insertResidentsInSquare } from "../../adapters/db/fixtures.ts";
import { channelSettingsMode, claimDeliveryForSend } from "../../adapters/db/repo.ts";
import { startPostgres, type TestDb, type TestPostgres } from "../../adapters/db/testing.ts";
import { assertModeMatches, createBatchHandler, ModeMismatchError } from "./batch.ts";

let pg: TestPostgres;
let db: TestDb;
beforeAll(async () => {
  pg = await startPostgres();
  db = await pg.freshDb();
  await insertResidentsInSquare(db.owner, 6, ["sms"]);
});
afterAll(async () => {
  await pg?.stop();
});

const quota: Quota<Channel> = {
  take: () => Promise.resolve({ granted: true, waitMs: 0 }),
  takeAt: () => Promise.reject(new Error("not used")),
};

function stubProvider() {
  const sent: string[] = [];
  const provider: ProviderClient = {
    send(key) {
      sent.push(key);
      return Promise.resolve({
        result: { kind: "response", status: 202, body: { kind: "accepted", replayed: false } },
        providerMessageId: `pm-${sent.length}`,
        retryAfterSeconds: null,
        providerMode: null,
      });
    },
    info: () => Promise.reject(new Error("not used")),
  };
  return { provider, sent };
}

function handler(
  providerMode: ProviderMode,
  provider: ProviderClient,
  afterAccept: () => void = () => {},
  onFatal: (e: Error) => void = (e) => {
    throw e;
  },
  signal: AbortSignal = new AbortController().signal,
) {
  return createBatchHandler({
    sql: db.app,
    channel: "sms",
    providerMode,
    workerId: "test-worker",
    quota,
    provider,
    leaseMs: 30_000,
    sendTimeoutMs: 1_000,
    leaseMarginMs: 500,
    backoff: { baseMs: 1, capMs: 2 },
    maxRetryAfterMs: 10,
    limit: (task) => task(),
    onFatal,
    afterAccept,
    signal,
    rng: () => 0.5,
    log: () => {},
  });
}

async function batchOf(alertId: string) {
  const rows = await db.app<{ batch_id: number }[]>`
    select distinct batch_id from deliveries where alert_id = ${alertId}`;
  expect(rows).toHaveLength(1);
  return { batchId: Number(rows[0]!.batch_id), alertId, channel: "sms" as const };
}

async function states(alertId: string) {
  const rows = await db.app<{ attempt_state: string; n: number }[]>`
    select attempt_state::text, count(*)::int as n from deliveries
     where alert_id = ${alertId} group by 1 order by 1`;
  return Object.fromEntries(rows.map((r) => [r.attempt_state, r.n]));
}

describe("mode safety", () => {
  test("startup: channel_settings must equal PROVIDER_MODE", async () => {
    const configured = await channelSettingsMode(db.app, "sms");
    expect(configured).toBe("keyed");
    expect(() => assertModeMatches("sms", configured, "keyed")).not.toThrow();
    expect(() => assertModeMatches("sms", configured, "unkeyed")).toThrow(ModeMismatchError);
    expect(() => assertModeMatches("sms", undefined, "keyed")).toThrow(/missing/);
  });

  test("a batch whose alert froze another mode is not claimed or sent; the handler throws", async () => {
    const { alertId } = await alertWithDeliveries(db, { mode: "keyed" });
    const msg = await batchOf(alertId);
    const { provider, sent } = stubProvider();
    await expect(handler("unkeyed", provider)(msg)).rejects.toThrow(ModeMismatchError);
    expect(sent).toEqual([]);
    expect(await states(alertId)).toEqual({ queued: 6 });
    const logged = await db.app<{ n: number }[]>`
      select count(*)::int as n from attempt_log l join deliveries d on d.id = l.delivery_id
       where d.alert_id = ${alertId}`;
    expect(logged[0]!.n).toBe(0);
  });

  test("a provider whose live mode is not PROVIDER_MODE refuses with 412: nothing accepted, deliveries queued, onFatal stops the worker", async () => {
    const { alertId } = await alertWithDeliveries(db, { mode: "keyed" });
    // channel_settings and PROVIDER_MODE say keyed; the provider was switched to unkeyed.
    const fake = createFakeProvider({ channel: "sms", mode: "unkeyed", seed: 1 });
    const provider = createProviderClient({
      baseUrl: "http://fake.test",
      expectedMode: "keyed",
      fetch: (url, init) => Promise.resolve(fake.app.request(url, init)),
    });
    const stop = new AbortController();
    const fatal: Error[] = [];
    const h = handler(
      "keyed",
      provider,
      () => {},
      (e) => {
        fatal.push(e);
        stop.abort();
      },
      stop.signal,
    );
    await expect(h(await batchOf(alertId))).rejects.toThrow(/not settled/);
    // Sends already in flight when the first refusal stopped the worker are refused too.
    expect(fatal.length).toBeGreaterThanOrEqual(1);
    for (const e of fatal) {
      expect(e).toBeInstanceOf(ModeMismatchError);
      expect(e.message).toMatch(/live mode unkeyed, PROVIDER_MODE keyed/);
    }
    const l = fake.ledger.snapshot();
    expect(l.attempts.map((a) => a.result)).toEqual(fatal.map(() => "mode_mismatch"));
    expect(l.acceptances).toEqual([]);
    // Each refused delivery is queued(2), neither failed nor uncertain; the rest stay queued(1).
    expect(await states(alertId)).toEqual({ queued: 6 });
    const refused = await db.app<{ attempt_no: number; attempt_uncertain: boolean }[]>`
      select attempt_no, attempt_uncertain from deliveries
       where alert_id = ${alertId} and attempt_no > 1`;
    expect(refused).toEqual(fatal.map(() => ({ attempt_no: 2, attempt_uncertain: false })));
  });

  test("the matching mode sends every delivery once", async () => {
    const { alertId } = await alertWithDeliveries(db, { mode: "unkeyed" });
    const { provider, sent } = stubProvider();
    await handler("unkeyed", provider)(await batchOf(alertId));
    expect(sent).toHaveLength(6);
    expect(new Set(sent).size).toBe(6);
    expect(await states(alertId)).toEqual({ accepted: 6 });
  });
});

describe("per-delivery claim", () => {
  test("a delivery that throws after its acceptance stays sending; the rest of the batch is sent", async () => {
    const { alertId } = await alertWithDeliveries(db, { mode: "unkeyed" });
    const { provider, sent } = stubProvider();
    let hits = 0;
    const crash = new Error("simulated crash");
    const h = handler("unkeyed", provider, () => {
      hits += 1;
      if (hits === 3) throw crash;
    });
    // The rejected delivery stands in for the killed process: nothing after the failpoint runs.
    await expect(h(await batchOf(alertId))).rejects.toThrow(/not settled/);
    expect(sent).toHaveLength(6);
    expect(await states(alertId)).toEqual({ accepted: 5, sending: 1 });
  });

  test("with one delivery in flight, only that one is in sending when the worker dies", async () => {
    const { alertId } = await alertWithDeliveries(db, { mode: "unkeyed" });
    const { provider } = stubProvider();
    let hits = 0;
    let crashed = false;
    let release: () => void = () => {};
    const dead = new Promise<void>((r) => (release = r));
    const h = createBatchHandler({
      sql: db.app,
      channel: "sms",
      providerMode: "unkeyed",
      workerId: "test-worker",
      quota,
      provider,
      leaseMs: 30_000,
      sendTimeoutMs: 1_000,
      leaseMarginMs: 500,
      backoff: { baseMs: 1, capMs: 2 },
      maxRetryAfterMs: 10,
      // One in flight; after the crash nothing runs any more (the process is gone).
      limit: (() => {
        let chain = Promise.resolve() as Promise<unknown>;
        return <T>(task: () => Promise<T>) => {
          const run = chain.then(() => (crashed ? new Promise<T>(() => {}) : task()));
          chain = run.catch(() => {});
          return run;
        };
      })(),
      onFatal: (e) => {
        throw e;
      },
      afterAccept: () => {
        hits += 1;
        if (hits === 3) {
          crashed = true;
          release();
          throw new Error("killed");
        }
      },
      signal: new AbortController().signal,
      rng: () => 0.5,
      log: () => {},
    });
    void h(await batchOf(alertId)).catch(() => {});
    await dead;
    await new Promise((r) => setTimeout(r, 200));
    // The 3rd delivery was accepted but never recorded; the 4th to 6th were never claimed.
    expect(await states(alertId)).toEqual({ accepted: 2, queued: 3, sending: 1 });
  });

  test("claimDeliveryForSend returns the send data once and nothing for a non-queued delivery", async () => {
    const { deliveryIds } = await alertWithDeliveries(db, { mode: "keyed" });
    const id = deliveryIds[0]!;
    const lease = new Date(Date.now() + 60_000);
    const c = await claimDeliveryForSend(db.app, { deliveryId: id, leaseUntil: lease });
    expect(c).toMatchObject({ deliveryId: id, attemptNo: 1, mode: "keyed", channel: "sms" });
    expect(c?.recipient).toMatch(/^\+999/);
    expect(await claimDeliveryForSend(db.app, { deliveryId: id, leaseUntil: lease })).toBe(
      undefined,
    );
  });
});
