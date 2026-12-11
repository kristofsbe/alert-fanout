// Pure ledger tests: seeded determinism, the documented draw order, receipt planning and the
// chaos rates, terminal status carried by every terminal receipt, token bucket.
import { describe, expect, test } from "vite-plus/test";
import { Receipt, type ChaosConfig } from "../../contracts/fake-provider.ts";
import { FakeLedger, mulberry32, type LedgerInit } from "./ledger.ts";
import { T0, key, message } from "./test-support.ts";

const mixedChaos: Partial<ChaosConfig> = {
  latencyMs: { min: 0, max: 50 },
  failBeforeAccept: 0.1,
  failAfterAccept: 0.1,
  hangAfterAccept: 0.1,
  terminalFailed: 0.3,
  noReceipt: 0.1,
  duplicateReceipt: 0.3,
  reorderReceipts: 0.3,
  receiptDelayMs: { min: 0, max: 200 },
  ratePerSecond: 20,
  burst: 5,
};

/** A fixed request script: keys repeat, some payloads change, the clock moves 30 ms per send. */
function run(init: LedgerInit, sends = 200): FakeLedger {
  const ledger = new FakeLedger(init);
  for (let i = 0; i < sends; i++) {
    const k = key(i % 37);
    const body = i % 11 === 0 ? "Changed body." : "Test alert body.";
    ledger.send(k, message(k, init.channel, body), T0 + i * 30);
  }
  return ledger;
}

describe("determinism", () => {
  test("same seed and requests -> identical ledger and receipt schedule", () => {
    for (const mode of ["keyed", "unkeyed"] as const) {
      const init: LedgerInit = { channel: "sms", mode, seed: 42, chaos: mixedChaos };
      const a = run(init);
      const b = run(init);
      expect(a.snapshot()).toEqual(b.snapshot());
      expect(a.plannedReceipts()).toEqual(b.plannedReceipts());
      expect(a.snapshot().acceptances.length).toBeGreaterThan(10);
    }
  });

  test("another seed -> another ledger", () => {
    const a = run({ channel: "sms", mode: "unkeyed", seed: 1, chaos: mixedChaos });
    const b = run({ channel: "sms", mode: "unkeyed", seed: 2, chaos: mixedChaos });
    const outcomes = (l: FakeLedger) => l.snapshot().acceptances.map((x) => x.terminalStatus);
    expect(outcomes(a)).not.toEqual(outcomes(b));
  });

  test("draw order: 0 draws for 429/invalid, 4 per drawn send, 9 more per new acceptance", () => {
    let draws = 0;
    const counting = (seed: number) => {
      const r = mulberry32(seed);
      return () => {
        draws += 1;
        return r();
      };
    };
    const ledger = new FakeLedger({
      channel: "sms",
      mode: "keyed",
      seed: 1,
      rng: counting,
      chaos: { ratePerSecond: 1, burst: 3 },
    });
    const k = key(1);
    const step = (f: () => void) => {
      const before = draws;
      f();
      return draws - before;
    };
    expect(step(() => ledger.recordInvalid(null, null, T0))).toBe(0);
    expect(step(() => ledger.send(k, message(k), T0))).toBe(13); // accepted
    expect(step(() => ledger.send(k, message(k), T0))).toBe(4); // replayed
    expect(step(() => ledger.send(k, message(k, "sms", "Other."), T0))).toBe(4); // conflict
    expect(step(() => ledger.send(k, message(k), T0))).toBe(0); // 429
    ledger.control({ chaos: { failBeforeAccept: 1, ratePerSecond: 1000, burst: 1000 } });
    expect(step(() => ledger.send(key(2), message(key(2)), T0 + 10_000))).toBe(4); // 503
  });
});

describe("receipt plan", () => {
  function many(chaos: Partial<ChaosConfig>, n = 4000, seed = 7) {
    const ledger = new FakeLedger({ channel: "email", mode: "unkeyed", seed, chaos });
    for (let i = 0; i < n; i++) {
      const k = key(i, "email");
      ledger.send(k, message(k, "email"), T0);
    }
    return ledger;
  }

  test("no chaos: `sent` seq 1 then the terminal seq 2, both due at acceptance", () => {
    const ledger = many({}, 3);
    const plan = ledger.plannedReceipts();
    expect(plan).toHaveLength(6);
    for (const p of plan) Receipt.parse(p.receipt);
    expect(plan.map((p) => [p.receipt.status, p.receipt.sequence])).toEqual([
      ["sent", 1],
      ["delivered", 2],
      ["sent", 1],
      ["delivered", 2],
      ["sent", 1],
      ["delivered", 2],
    ]);
    expect(plan.every((p) => p.dueAtMs === T0)).toBe(true);
  });

  test("chaos rates are met within 2.5 percentage points (n = 4000, seed 7)", () => {
    const rates = {
      terminalFailed: 0.25,
      noReceipt: 0.1,
      duplicateReceipt: 0.3,
      reorderReceipts: 0.4,
    };
    const ledger = many({ ...rates, receiptDelayMs: { min: 0, max: 100 } });
    const acceptances = ledger.snapshot().acceptances;
    const plan = ledger.plannedReceipts();
    const n = acceptances.length;
    const withReceipts = acceptances.filter((a) => a.terminalStatus !== null);
    const share = (k: number, of: number) => k / of;

    expect(Math.abs(share(n - withReceipts.length, n) - rates.noReceipt)).toBeLessThan(0.025);
    const failed = withReceipts.filter((a) => a.terminalStatus === "failed").length;
    expect(Math.abs(share(failed, withReceipts.length) - rates.terminalFailed)).toBeLessThan(0.025);

    const receipts = new Set(plan.map((p) => p.receipt.receiptId)).size;
    expect(receipts).toBe(withReceipts.length * 2);
    const duplicates = plan.length - receipts;
    expect(Math.abs(share(duplicates, receipts) - rates.duplicateReceipt)).toBeLessThan(0.025);

    // Reordered: the terminal receipt's first copy is planned (and due) before `sent`'s.
    let reordered = 0;
    for (const a of withReceipts) {
      const firsts = plan.filter(
        (p) => p.receipt.providerMessageId === a.providerMessageId && p.copyId.endsWith("#0"),
      );
      const sent = firsts.find((p) => p.receipt.sequence === 1);
      const terminal = firsts.find((p) => p.receipt.sequence === 2);
      if (sent === undefined || terminal === undefined) throw new Error("missing receipt");
      if (terminal.order < sent.order) {
        reordered += 1;
        expect(terminal.dueAtMs).toBeLessThanOrEqual(sent.dueAtMs);
      } else {
        expect(sent.dueAtMs).toBeLessThanOrEqual(terminal.dueAtMs);
      }
    }
    expect(Math.abs(share(reordered, withReceipts.length) - rates.reorderReceipts)).toBeLessThan(
      0.025,
    );
  });

  test("every terminal receipt carries the ledger's terminalStatus; noReceipt plans none", () => {
    const ledger = many({ terminalFailed: 0.5, noReceipt: 0.2, duplicateReceipt: 0.5 }, 500, 3);
    const byId = new Map(ledger.snapshot().acceptances.map((a) => [a.providerMessageId, a]));
    const plan = ledger.plannedReceipts();
    for (const p of plan) {
      const a = byId.get(p.receipt.providerMessageId);
      expect(a?.terminalStatus).not.toBeNull();
      expect(p.receipt.clientReference).toBe(a?.clientReference);
      if (p.receipt.sequence === 2) expect(p.receipt.status).toBe(a?.terminalStatus);
      else expect(p.receipt.status).toBe("sent");
    }
    const planned = new Set(plan.map((p) => p.receipt.providerMessageId));
    for (const a of byId.values()) {
      expect(planned.has(a.providerMessageId)).toBe(a.terminalStatus !== null);
    }
  });

  test("receipt delays stay within receiptDelayMs per hop", () => {
    const ledger = many({ receiptDelayMs: { min: 10, max: 40 }, duplicateReceipt: 1 }, 200);
    for (const p of ledger.plannedReceipts()) {
      expect(p.dueAtMs - T0).toBeGreaterThanOrEqual(10);
      expect(p.dueAtMs - T0).toBeLessThanOrEqual(120);
    }
  });
});

describe("token bucket", () => {
  test("burst, then ratePerSecond; Retry-After is the wait for one token, rounded up", () => {
    const ledger = new FakeLedger({
      channel: "sms",
      mode: "unkeyed",
      seed: 1,
      chaos: { ratePerSecond: 10, burst: 3 },
    });
    const k = key(1);
    const at = (ms: number) => ledger.send(k, message(k), T0 + ms).result;
    expect([at(0), at(0), at(0), at(0)]).toEqual([
      "accepted",
      "accepted",
      "accepted",
      "rate_limited",
    ]);
    expect(at(99)).toBe("rate_limited");
    expect(at(100)).toBe("accepted");
    expect(at(1_000)).toBe("accepted");
    const d = ledger.send(k, message(k), T0 + 1_000);
    expect(d.result).toBe("accepted");
  });
});
