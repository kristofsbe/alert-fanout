// Named traces of spec/delivery.qnt replayed against the real database functions and the
// in-process fake provider. Each step is one Quint action (claim, send with a result, respond,
// crash, reap, applyReceipt); after each step the database and the ledger must be in the state
// the model reaches, and the model's safety invariants must hold on the real state:
// atMostOneAcceptance, acceptedIsReal, failedIsReal, outcomeIsTruth.
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import type { ChaosConfig, ProviderMode, Receipt } from "../../contracts/fake-provider.ts";
import { alertWithDeliveries, insertResidents } from "../../adapters/db/fixtures.ts";
import {
  applyReceipt,
  claimDeliveryForSend,
  readDelivery,
  reapExpiredLeases,
  recordAttempt,
  type ClaimedDelivery,
  type ReceiptResult,
} from "../../adapters/db/repo.ts";
import { startPostgres, type TestDb, type TestPostgres } from "../../adapters/db/testing.ts";
import { createProviderClient, type ProviderSend } from "../../adapters/provider/client.ts";
import { parseDeliveryKey } from "../../core/key.ts";
import { classifyProviderResult } from "../../core/provider-result.ts";
import { createFakeProvider } from "../fake-provider/app.ts";
import { attemptWrite } from "./attempt.ts";

let pg: TestPostgres;
let db: TestDb;
beforeAll(async () => {
  pg = await startPostgres();
  db = await pg.freshDb();
  await insertResidents(db.owner, [{ lon: 4.05, lat: 51.05 }]);
});
afterAll(async () => {
  await pg?.stop();
});

/** The model's `send` results, as provider chaos that forces them. */
type Res = "ROk" | "RAmbiguous" | "RReject";
const FORCE: Record<Res, Partial<ChaosConfig>> = {
  ROk: { failBeforeAccept: 0, failAfterAccept: 0 },
  RAmbiguous: { failBeforeAccept: 0, failAfterAccept: 1 }, // accepted, then 500
  RReject: { failBeforeAccept: 1, failAfterAccept: 0 }, // 503, nothing accepted
};

type Model = {
  st: "queued" | "sending" | "accepted" | "failed" | "unknown";
  n: number;
  uncertain: boolean;
  outcome: "sent" | "delivered" | "failed" | null;
  acceptances: number;
};

/** One delivery key, as the model's `k`: the real system under the model's actions. */
let harnesses = 0;
async function harness(mode: ProviderMode) {
  const { deliveryIds } = await alertWithDeliveries(db, { mode, maxAttempts: 3 });
  const id = deliveryIds[0]!;
  const provider = createFakeProvider({
    channel: "sms",
    mode,
    // Receipt ids derive from the seed; one database for all traces, so a seed per trace.
    seed: ++harnesses,
    chaos: { terminalFailed: 0, noReceipt: 0, receiptDelayMs: { min: 0, max: 0 } },
    sleep: () => Promise.resolve(),
  });
  const client = createProviderClient({
    baseUrl: "http://fake.test",
    expectedMode: mode,
    fetch: (url, init) => Promise.resolve(provider.app.request(url, init)),
  });
  let claimed: ClaimedDelivery | undefined;
  let response: { n: number; sent: ProviderSend } | undefined;
  const receipts = (status: Receipt["status"]) =>
    provider.ledger
      .plannedReceipts()
      .map((p) => p.receipt)
      .filter((r) => r.status === status);

  return {
    async claim(leaseMs = 60_000) {
      claimed = await claimDeliveryForSend(db.app, {
        deliveryId: id,
        leaseUntil: new Date(Date.now() + leaseMs),
      });
      expect(claimed).toBeDefined();
    },
    async send(res: Res) {
      if (!claimed) throw new Error("send before claim");
      await provider.app.request("/v1/_control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chaos: FORCE[res] }),
      });
      const key = parseDeliveryKey(claimed.deliveryKey);
      if (!key.ok) throw new Error("bad key");
      const sent = await client.send(
        key.value,
        { channel: "sms", to: claimed.recipient, title: claimed.title, body: claimed.body },
        { timeoutMs: 1_000 },
      );
      const d = await readDelivery(db.app, id);
      response = { n: d!.attemptNo, sent };
    },
    async respond() {
      if (!response) throw new Error("respond without a response");
      const w = attemptWrite(
        classifyProviderResult(response.sent.result),
        response.sent.providerMessageId,
      );
      await recordAttempt(db.app, {
        deliveryId: id,
        attemptNo: response.n,
        toState: w.toState,
        ambiguous: w.ambiguous,
        ...(w.providerMessageId === undefined ? {} : { providerMessageId: w.providerMessageId }),
      });
      response = undefined;
    },
    crash() {
      response = undefined;
    },
    async reap() {
      await reapExpiredLeases(db.app, { now: new Date(Date.now() + 120_000) });
    },
    async applyReceipt(status: Receipt["status"], copy = 0): Promise<ReceiptResult> {
      const r = receipts(status)[copy];
      if (!r) throw new Error(`no ${status} receipt planned`);
      return applyReceipt(db.app, r);
    },
    /** Real state in the model's terms, with the safety invariants checked on it. */
    async state(): Promise<Model> {
      const d = (await readDelivery(db.app, id))!;
      const ledger = provider.ledger.snapshot();
      const acc = ledger.acceptances.filter((a) => a.idempotencyKey === d.deliveryKey);
      const truth = acc[0]?.terminalStatus ?? null;
      // atMostOneAcceptance (the claim), acceptedIsReal, failedIsReal, outcomeIsTruth
      expect(acc.length).toBeLessThanOrEqual(1);
      if (d.attemptState === "accepted") {
        expect(acc.length).toBeGreaterThanOrEqual(1);
        expect(d.providerMessageId).toBe(acc[0]?.providerMessageId);
      }
      if (d.attemptState === "failed") expect(acc).toHaveLength(0);
      if (d.outcomeState === "delivered" || d.outcomeState === "failed") {
        expect(d.outcomeState).toBe(truth);
      }
      return {
        st: d.attemptState,
        n: d.attemptNo,
        uncertain: d.attemptUncertain,
        outcome: d.outcomeState,
        acceptances: acc.length,
      };
    },
  };
}

describe("Quint trace replay (spec/delivery.qnt)", () => {
  test("keyed: claim, send ROk, crash, reap, claim, send ROk (replayed), respond", async () => {
    const h = await harness("keyed");
    await h.claim();
    await h.send("ROk");
    expect(await h.state()).toMatchObject({ st: "sending", n: 1, acceptances: 1 });
    h.crash();
    await h.reap();
    expect(await h.state()).toMatchObject({ st: "queued", n: 2, uncertain: true, acceptances: 1 });
    await h.claim();
    await h.send("ROk");
    await h.respond();
    expect(await h.state()).toEqual({
      st: "accepted",
      n: 2,
      uncertain: true,
      outcome: null,
      acceptances: 1,
    });
  });

  test("unkeyed: claim, send RAmbiguous, respond (unknown), receipts terminal, sent (stale), terminal again (duplicate)", async () => {
    const h = await harness("unkeyed");
    await h.claim();
    await h.send("RAmbiguous");
    await h.respond();
    expect(await h.state()).toEqual({
      st: "unknown",
      n: 1,
      uncertain: true,
      outcome: null,
      acceptances: 1,
    });
    expect(await h.applyReceipt("delivered")).toBe("applied");
    expect(await h.state()).toEqual({
      st: "accepted",
      n: 1,
      uncertain: true,
      outcome: "delivered",
      acceptances: 1,
    });
    expect(await h.applyReceipt("sent")).toBe("stale");
    expect(await h.applyReceipt("delivered")).toBe("duplicate");
    expect(await h.state()).toMatchObject({ st: "accepted", outcome: "delivered" });
  });

  test("keyed: claim, send RAmbiguous, receipt sent while sending, respond: accepted (a receipt proves acceptance)", async () => {
    const h = await harness("keyed");
    await h.claim();
    await h.send("RAmbiguous");
    expect(await h.applyReceipt("sent")).toBe("applied");
    expect(await h.state()).toMatchObject({ st: "sending", outcome: "sent", acceptances: 1 });
    await h.respond();
    expect(await h.state()).toEqual({
      st: "accepted",
      n: 1,
      uncertain: true,
      outcome: "sent",
      acceptances: 1,
    });
  });

  test("keyed: send RReject until the limit is failed only when nothing was accepted", async () => {
    const h = await harness("keyed");
    for (let n = 1; n <= 3; n++) {
      await h.claim();
      await h.send("RReject");
      await h.respond();
    }
    expect(await h.state()).toEqual({
      st: "failed",
      n: 3,
      uncertain: false,
      outcome: null,
      acceptances: 0,
    });
  });
});
