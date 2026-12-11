// Receipt emitter tests with a manual clock and an in-memory receiver (no network, no timers).
import { describe, expect, test } from "vite-plus/test";
import { Receipt, type ChaosConfig } from "../../contracts/fake-provider.ts";
import { FakeLedger } from "./ledger.ts";
import { createReceiptEmitter, type PostReceipt, type Timers } from "./receipts.ts";
import { clock, key, message } from "./test-support.ts";

const URL = "http://receiver.test/receipts/sms";

function setup(chaos: Partial<ChaosConfig> = {}, receiver: (r: Receipt) => boolean = () => true) {
  const c = clock();
  const ledger = new FakeLedger({ channel: "sms", mode: "keyed", seed: 5, chaos, receiptUrl: URL });
  const received: Receipt[] = [];
  const post: PostReceipt = (url, r) => {
    expect(url).toBe(URL);
    received.push(Receipt.parse(r));
    return Promise.resolve(receiver(r));
  };
  const emitter = createReceiptEmitter({ ledger, now: c.now, post, retryBaseMs: 100 });
  const sendN = (n: number) => {
    for (let i = 0; i < n; i++) ledger.send(key(i), message(key(i)), c.now());
  };
  return { c, ledger, received, emitter, sendN };
}

describe("receipt emitter", () => {
  test("posts receipts only once due, in emission order, and records them as emitted", async () => {
    const s = setup({ receiptDelayMs: { min: 100, max: 100 } });
    s.sendN(1);
    expect(s.emitter.pendingReceipts).toBe(2);
    await s.emitter.tick();
    expect(s.received).toEqual([]);
    s.c.advance(100);
    await s.emitter.tick();
    expect(s.received.map((r) => r.status)).toEqual(["sent"]);
    s.c.advance(100);
    await s.emitter.tick();
    expect(s.received.map((r) => r.sequence)).toEqual([1, 2]);
    const [a] = s.ledger.snapshot().acceptances;
    expect(a?.receiptsEmitted).toEqual(s.received.map((r) => r.receiptId));
    expect(s.emitter.pendingReceipts).toBe(0);
  });

  test("retries a receipt on non-2xx with backoff until the receiver takes it", async () => {
    let refusals = 3;
    const s = setup({}, () => refusals-- <= 0);
    s.sendN(1);
    expect(await s.emitter.tick()).toEqual({ delivered: 0, failed: 2 }); // refusals 3 -> 1
    expect(s.emitter.pendingReceipts).toBe(2);
    await s.emitter.tick(); // retry not due yet
    expect(s.received).toHaveLength(2);
    s.c.advance(100); // first retry after 100 ms
    expect(await s.emitter.tick()).toEqual({ delivered: 1, failed: 1 });
    s.c.advance(100); // second failure backs off 200 ms
    expect(await s.emitter.tick()).toEqual({ delivered: 0, failed: 0 });
    s.c.advance(100);
    expect(await s.emitter.tick()).toEqual({ delivered: 1, failed: 0 });
    expect(s.emitter.pendingReceipts).toBe(0);
    // At least once: each receipt id reached the receiver, some more than once.
    const ids = s.received.map((r) => r.receiptId);
    expect(new Set(ids).size).toBe(2);
    expect(ids.length).toBe(5);
    expect(s.ledger.snapshot().acceptances[0]?.receiptsEmitted).toHaveLength(2);
  });

  test("a thrown post counts as a failure, not a lost receipt", async () => {
    const c = clock();
    const ledger = new FakeLedger({ channel: "sms", mode: "keyed", seed: 1, receiptUrl: URL });
    let fail = true;
    const emitter = createReceiptEmitter({
      ledger,
      now: c.now,
      post: () => (fail ? Promise.reject(new Error("ECONNREFUSED")) : Promise.resolve(true)),
    });
    ledger.send(key(1), message(key(1)), c.now());
    expect(await emitter.tick()).toEqual({ delivered: 0, failed: 2 });
    fail = false;
    c.advance(10_000);
    expect(await emitter.tick()).toEqual({ delivered: 2, failed: 0 });
  });

  test("receiptsPaused holds receipts back; resuming sends them", async () => {
    const s = setup();
    s.ledger.control({ receiptsPaused: true });
    s.sendN(3);
    await s.emitter.tick();
    expect(s.received).toEqual([]);
    expect(s.ledger.snapshot().pendingReceipts).toBe(6);
    s.ledger.control({ receiptsPaused: false });
    await s.emitter.tick();
    expect(s.received).toHaveLength(6);
    expect(s.ledger.snapshot().pendingReceipts).toBe(0);
  });

  test("pausing mid-pass puts the rest back", async () => {
    const s = setup({}, () => {
      s.ledger.control({ receiptsPaused: true });
      return true;
    });
    s.sendN(2);
    await s.emitter.tick();
    expect(s.received).toHaveLength(1);
    expect(s.emitter.pendingReceipts).toBe(3);
    s.ledger.control({ receiptsPaused: false });
    await s.emitter.tick();
    expect(s.emitter.pendingReceipts).toBe(2);
  });

  test("no receiptUrl: nothing is posted, receipts stay pending", async () => {
    const c = clock();
    const ledger = new FakeLedger({ channel: "sms", mode: "keyed", seed: 1 });
    let posts = 0;
    const emitter = createReceiptEmitter({
      ledger,
      now: c.now,
      post: () => {
        posts += 1;
        return Promise.resolve(true);
      },
    });
    ledger.send(key(1), message(key(1)), c.now());
    await emitter.tick();
    expect(posts).toBe(0);
    expect(emitter.pendingReceipts).toBe(2);
    ledger.control({ receiptUrl: URL });
    await emitter.tick();
    expect(posts).toBe(2);
  });

  test("a reset during a pass drops the in-flight copies", async () => {
    const s = setup({}, () => {
      s.ledger.control({ reset: true });
      return true;
    });
    s.sendN(1);
    await s.emitter.tick();
    expect(s.emitter.pendingReceipts).toBe(0);
    expect(s.ledger.snapshot().acceptances).toEqual([]);
  });

  test("a reset during a pass posts none of the cleared copies after it", async () => {
    let resets = 1;
    const s = setup({}, () => {
      if (resets-- > 0) s.ledger.control({ reset: true });
      return true;
    });
    s.sendN(3); // 6 copies due now, taken in one pass
    await s.emitter.tick();
    // Only the copy whose post triggered the reset reached the receiver.
    expect(s.received).toHaveLength(1);
    expect(s.emitter.pendingReceipts).toBe(0);
    // A new acceptance after the reset still gets its receipts.
    s.sendN(1);
    await s.emitter.tick();
    expect(s.received).toHaveLength(3);
    const [a] = s.ledger.snapshot().acceptances;
    expect(a?.receiptsEmitted).toEqual(s.received.slice(1).map((r) => r.receiptId));
  });

  test("pendingReceipts reaches 0 only once every copy, duplicates included, got a 2xx", async () => {
    let calls = 0;
    const s = setup({ duplicateReceipt: 1, reorderReceipts: 0.5 }, () => ++calls % 3 !== 0);
    s.sendN(4); // 4 messages x (sent, terminal) x 2 copies
    const planned = s.ledger.plannedReceipts();
    expect(planned).toHaveLength(16);
    let acked = 0;
    for (let i = 0; i < 50 && s.emitter.pendingReceipts > 0; i++) {
      const { delivered } = await s.emitter.tick();
      acked += delivered;
      expect(s.emitter.pendingReceipts).toBe(planned.length - acked);
      s.c.advance(1_000);
    }
    expect(s.emitter.pendingReceipts).toBe(0);
    expect(acked).toBe(16);
    // A duplicate copy keeps its receiptId: 8 distinct ids, each emitted exactly twice.
    const emitted = s.ledger.snapshot().acceptances.flatMap((a) => a.receiptsEmitted);
    expect(emitted).toHaveLength(16);
    expect(new Set(emitted).size).toBe(8);
    expect(new Set(s.received.map((r) => r.receiptId))).toEqual(new Set(emitted));
  });

  test("under receipt chaos every terminal receipt received carries the ledger's terminalStatus", async () => {
    let n = 0;
    const s = setup(
      {
        terminalFailed: 0.4,
        noReceipt: 0.15,
        duplicateReceipt: 0.4,
        reorderReceipts: 0.5,
        receiptDelayMs: { min: 0, max: 300 },
      },
      () => n++ % 4 !== 0, // every 4th post is refused
    );
    s.sendN(300);
    for (let t = 0; t < 400 && s.emitter.pendingReceipts > 0; t++) {
      s.c.advance(50);
      await s.emitter.tick();
    }
    expect(s.emitter.pendingReceipts).toBe(0);
    const ledger = s.ledger.snapshot();
    const byId = new Map(ledger.acceptances.map((a) => [a.providerMessageId, a]));
    const terminal = s.received.filter((r) => r.sequence === 2);
    expect(terminal.length).toBeGreaterThan(200);
    for (const r of terminal) expect(r.status).toBe(byId.get(r.providerMessageId)?.terminalStatus);
    for (const a of ledger.acceptances) {
      const got = new Set(
        s.received
          .filter((r) => r.providerMessageId === a.providerMessageId)
          .map((r) => r.receiptId),
      );
      // Everything the ledger says was emitted reached the receiver.
      for (const id of a.receiptsEmitted) expect(got.has(id)).toBe(true);
      if (a.terminalStatus === null) expect(got.size).toBe(0);
      else expect(got.size).toBe(2);
    }
    // Duplicates and reorders actually reached the receiver.
    const ids = s.received.map((r) => r.receiptId);
    expect(ids.length).toBeGreaterThan(new Set(ids).size);
    const firstSeen = new Map<string, number>();
    s.received.forEach((r, i) => {
      if (!firstSeen.has(r.receiptId)) firstSeen.set(r.receiptId, i);
    });
    const reordered = ledger.acceptances.filter(
      (a) =>
        a.terminalStatus !== null &&
        (firstSeen.get(`${a.providerMessageId}-r2`) ?? 0) <
          (firstSeen.get(`${a.providerMessageId}-r1`) ?? 0),
    );
    expect(reordered.length).toBeGreaterThan(50);
  });

  test("start/stop drive tick from the injected timers", async () => {
    let fire: (() => void) | null = null;
    const timers: Timers = {
      setInterval: (fn) => {
        fire = fn;
        return 1;
      },
      clearInterval: () => {
        fire = null;
      },
    };
    const c = clock();
    const ledger = new FakeLedger({ channel: "sms", mode: "keyed", seed: 1, receiptUrl: URL });
    let posts = 0;
    const emitter = createReceiptEmitter({
      ledger,
      now: c.now,
      timers,
      post: () => {
        posts += 1;
        return Promise.resolve(true);
      },
    });
    emitter.start(10);
    ledger.send(key(1), message(key(1)), c.now());
    (fire as (() => void) | null)?.();
    await emitter.stop();
    expect(posts).toBe(2);
    expect(fire).toBeNull();
  });
});
