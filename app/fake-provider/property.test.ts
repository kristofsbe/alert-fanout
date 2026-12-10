// Property (fast-check, numRuns 300): for any sequence of sends through the HTTP app (random
// keys and repeats, changed payloads, invalid requests, concurrent batches, clock moves, either
// mode, random chaos), the ledger stays consistent with itself and with what clients saw, and
// keyed mode never has two acceptances for one key.
import fc from "fast-check";
import { expect, test } from "vite-plus/test";
import { Ledger, type AttemptResult, type ProviderMode } from "../../contracts/fake-provider.ts";
import { createFakeProvider } from "./app.ts";
import { clock, key, message, send } from "./test-support.ts";

const NUM_RUNS = 300;

const STATUS: Record<AttemptResult, number> = {
  accepted: 202,
  accepted_then_hung: 202,
  replayed: 200,
  invalid: 400,
  key_conflict: 409,
  rate_limited: 429,
  failed_before_accept: 503,
  accepted_then_failed: 500,
};
const ACCEPTING = new Set<AttemptResult>([
  "accepted",
  "accepted_then_failed",
  "accepted_then_hung",
]);

const rate = fc.double({ min: 0, max: 1, noNaN: true });
// The three failure rates are scaled so they sum to <= 1 (the contract rejects more).
const failureRates = fc
  .tuple(
    fc.oneof(fc.constant(0), rate),
    fc.oneof(fc.constant(0), rate),
    fc.oneof(fc.constant(0), rate),
  )
  .map(([a, b, c]) => {
    const scale = Math.max(1, (a + b + c) * 1.000001);
    return { failBeforeAccept: a / scale, failAfterAccept: b / scale, hangAfterAccept: c / scale };
  });
const chaosArb = fc.record({
  failures: failureRates,
  terminalFailed: rate,
  noReceipt: rate,
  duplicateReceipt: rate,
  reorderReceipts: rate,
  ratePerSecond: fc.integer({ min: 1, max: 50 }),
  burst: fc.integer({ min: 1, max: 10 }),
  latencyMs: fc.constant({ min: 0, max: 20 }),
  receiptDelayMs: fc.constant({ min: 0, max: 50 }),
});

const requestArb = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({ kind: fc.constant("send" as const), k: fc.nat(5), variant: fc.nat(1) }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("invalid" as const), k: fc.nat(5) }) },
);
type Req = typeof requestArb extends fc.Arbitrary<infer T> ? T : never;

const scenarioArb = fc.record({
  mode: fc.constantFrom<ProviderMode>("keyed", "unkeyed"),
  seed: fc.integer(),
  chaos: chaosArb,
  // Each batch is sent concurrently; the clock moves between batches.
  batches: fc.array(
    fc.record({
      requests: fc.array(requestArb, { minLength: 1, maxLength: 4 }),
      advanceMs: fc.nat(300),
    }),
    { minLength: 1, maxLength: 15 },
  ),
});

async function issue(app: ReturnType<typeof createFakeProvider>["app"], r: Req) {
  const k = key(r.k);
  if (r.kind === "invalid") return send(app, k, { ...message(k), to: "" });
  return send(app, k, message(k, "sms", r.variant === 0 ? "Body A." : "Body B."));
}

test(`ledger invariants hold for any send sequence (numRuns ${NUM_RUNS})`, async () => {
  await fc.assert(
    fc.asyncProperty(scenarioArb, async ({ mode, seed, chaos: { failures, ...rest }, batches }) => {
      const chaos = { ...rest, ...failures };
      const c = clock();
      const p = createFakeProvider({
        channel: "sms",
        mode,
        seed,
        chaos,
        now: c.now,
        sleep: () => Promise.resolve(),
      });
      const seen: { status: number; providerMessageId?: string }[] = [];
      for (const b of batches) {
        const responses = await Promise.all(b.requests.map((r) => issue(p.app, r)));
        for (const res of responses) {
          const body = (await res.json()) as { providerMessageId?: string };
          seen.push(
            body.providerMessageId === undefined
              ? { status: res.status }
              : { status: res.status, providerMessageId: body.providerMessageId },
          );
        }
        c.advance(b.advanceMs);
      }

      const ledger = Ledger.parse(await (await p.app.request("/v1/ledger")).json());
      const { attempts, acceptances } = ledger;

      // One attempt per request; attempts = sum of the result categories.
      const sent = batches.reduce((n, b) => n + b.requests.length, 0);
      expect(attempts).toHaveLength(sent);
      expect(attempts.map((a) => a.seq)).toEqual(attempts.map((_, i) => i + 1));
      const byResult = new Map<AttemptResult, number>();
      for (const a of attempts) byResult.set(a.result, (byResult.get(a.result) ?? 0) + 1);
      expect([...byResult.values()].reduce((x, y) => x + y, 0)).toBe(attempts.length);

      // What clients saw matches the ledger's categories, status for status.
      const expected = attempts.map((a) => STATUS[a.result]).sort((x, y) => x - y);
      expect(seen.map((s) => s.status).sort((x, y) => x - y)).toEqual(expected);

      // Acceptances = accepting attempts, one to one.
      const accepting = attempts.filter((a) => ACCEPTING.has(a.result));
      expect(acceptances).toHaveLength(accepting.length);
      expect(new Set(accepting.map((a) => a.providerMessageId))).toEqual(
        new Set(acceptances.map((a) => a.providerMessageId)),
      );
      const ids = new Set(acceptances.map((a) => a.providerMessageId));
      for (const s of seen)
        if (s.providerMessageId !== undefined) expect(ids.has(s.providerMessageId)).toBe(true);

      const perKey = new Map<string, number>();
      for (const a of acceptances)
        perKey.set(a.idempotencyKey, (perKey.get(a.idempotencyKey) ?? 0) + 1);
      if (mode === "keyed") {
        // The claim keyed mode supports: at most one acceptance per key.
        for (const n of perKey.values()) expect(n).toBeLessThanOrEqual(1);
        const first = new Map(acceptances.map((a) => [a.idempotencyKey, a.providerMessageId]));
        for (const a of attempts) {
          if (a.result === "replayed")
            expect(a.providerMessageId).toBe(first.get(a.idempotencyKey ?? ""));
          if (a.result === "key_conflict") expect(first.has(a.idempotencyKey ?? "")).toBe(true);
        }
      } else {
        expect(byResult.get("replayed") ?? 0).toBe(0);
        expect(byResult.get("key_conflict") ?? 0).toBe(0);
        for (const [k, n] of perKey) {
          expect(n).toBe(accepting.filter((a) => a.idempotencyKey === k).length);
        }
      }
      // Receipts planned only for acceptances that will get one.
      const planned = p.ledger.plannedReceipts();
      const silent = new Set(
        acceptances.filter((a) => a.terminalStatus === null).map((a) => a.providerMessageId),
      );
      for (const r of planned) expect(silent.has(r.receipt.providerMessageId)).toBe(false);
      expect(ledger.pendingReceipts).toBe(planned.length);
    }),
    { numRuns: NUM_RUNS },
  );
});
