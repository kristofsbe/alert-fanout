import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import {
  applyReceipt,
  initialOutcome,
  isTerminalOutcome,
  outcomeRank,
  type OutcomeState,
  type ReceiptInput,
} from "./outcome.ts";
import { fcParams } from "./testing/fc.ts";

const sent = (id: string): ReceiptInput => ({ receiptId: id, status: "sent", sequence: 1 });
const done = (id: string, status: "delivered" | "failed"): ReceiptInput => ({
  receiptId: id,
  status,
  sequence: 2,
});

function applyAll(receipts: readonly ReceiptInput[], from: OutcomeState = initialOutcome) {
  let state = from;
  const results = receipts.map((r) => {
    const step = applyReceipt(state, r);
    state = step.state;
    return step.result;
  });
  return { state, results };
}

describe("applyReceipt", () => {
  it("applies sent then terminal", () => {
    const { state, results } = applyAll([sent("a"), done("b", "delivered")]);
    expect(results).toEqual(["applied", "applied"]);
    expect(state.status).toBe("delivered");
  });

  it("ignores a receiptId already applied", () => {
    expect(applyAll([sent("a"), sent("a")]).results).toEqual(["applied", "duplicate"]);
  });

  it("ignores a lower sequence after a higher one", () => {
    const { state, results } = applyAll([done("b", "failed"), sent("a")]);
    expect(results).toEqual(["applied", "stale"]);
    expect(state.status).toBe("failed");
  });

  it("keeps the first terminal and reports a contradictory one", () => {
    const { state, results } = applyAll([
      done("b", "delivered"),
      done("c", "failed"),
      done("d", "delivered"),
    ]);
    expect(results).toEqual(["applied", "contradictory", "duplicate"]);
    expect(state.status).toBe("delivered");
  });
});

// A pool of distinct receipts (one id = one content, as the contract says), then a delivery order
// with repeats: duplicates, reordering and contradictory terminals from several messages.
const arbReceipts = fc
  .uniqueArray(
    fc.record({
      receiptId: fc.string({ minLength: 1, maxLength: 3 }),
      status: fc.constantFrom("sent" as const, "delivered" as const, "failed" as const),
    }),
    { minLength: 1, maxLength: 6, selector: (r) => r.receiptId },
  )
  .chain((pool) =>
    fc
      .array(fc.constantFrom(...pool), { maxLength: 12 })
      .map((order) =>
        order.map(({ receiptId, status }): ReceiptInput =>
          status === "sent"
            ? { receiptId, status, sequence: 1 }
            : { receiptId, status, sequence: 2 },
        ),
      ),
  );

describe("applyReceipt: properties", () => {
  it("the outcome only moves forward and never leaves a terminal status", () => {
    fc.assert(
      fc.property(arbReceipts, (receipts) => {
        let state = initialOutcome;
        for (const r of receipts) {
          const next = applyReceipt(state, r).state;
          if (outcomeRank(next.status) < outcomeRank(state.status)) return false;
          if (isTerminalOutcome(state.status) && next.status !== state.status) return false;
          if (next.sequence < state.sequence) return false;
          state = next;
        }
        return true;
      }),
      fcParams(10_000),
    );
  });

  it("the first terminal receipt wins; later different terminals are contradictory", () => {
    fc.assert(
      fc.property(arbReceipts, (receipts) => {
        const { state, results } = applyAll(receipts);
        const first = receipts.find((r) => isTerminalOutcome(r.status));
        if (first === undefined) return !isTerminalOutcome(state.status);
        const seen = new Set<string>();
        let passedFirst = false;
        for (const [i, r] of receipts.entries()) {
          const isNew = !seen.has(r.receiptId);
          seen.add(r.receiptId);
          if (passedFirst && isNew && isTerminalOutcome(r.status) && r.status !== first.status) {
            if (results[i] !== "contradictory") return false;
          }
          if (r === first) passedFirst = true;
        }
        return state.status === first.status;
      }),
      fcParams(10_000),
    );
  });

  it("applied exactly when the status changes; a repeated receipt changes nothing", () => {
    fc.assert(
      fc.property(arbReceipts, (receipts) => {
        let state = initialOutcome;
        for (const r of receipts) {
          const step = applyReceipt(state, r);
          if ((step.result === "applied") !== (step.state.status !== state.status)) return false;
          const again = applyReceipt(step.state, r);
          if (again.result !== "duplicate" || again.state !== step.state) return false;
          state = step.state;
        }
        return true;
      }),
      fcParams(10_000),
    );
  });

  it("one message's receipts in any order, with duplicates, end at its terminal status", () => {
    const arb = fc.constantFrom("delivered" as const, "failed" as const).chain((terminal) =>
      fc
        .shuffledSubarray([sent("s"), done("t", terminal), sent("s"), done("t", terminal)], {
          minLength: 4,
        })
        .map((order) => ({ terminal, order })),
    );
    fc.assert(
      fc.property(arb, ({ terminal, order }) => applyAll(order).state.status === terminal),
      fcParams(10_000),
    );
  });
});
