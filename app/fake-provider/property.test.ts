// Property (fast-check, numRuns 300): for any sequence of sends through the HTTP app (random
// keys and repeats, changed payloads, invalid requests, wrong expected modes, concurrent batches,
// clock moves, either mode, random chaos), the ledger stays consistent with itself and with what
// clients saw, and keyed mode never has two acceptances for one key. Every response body is checked against the
// ledger attempt it names, and a second run with the same seed and requests gives the same
// ledger and the same responses (D8).
import fc from "fast-check";
import { expect, test } from "vite-plus/test";
import {
  EXPECTED_MODE_HEADER,
  Ledger,
  PROVES_NO_NEW_ACCEPTANCE,
  SendMessageAccepted,
  SendMessageError,
  type AttemptResult,
  type ProviderMode,
} from "../../contracts/fake-provider.ts";
import { createFakeProvider } from "./app.ts";
import { clock, key, message, send } from "./test-support.ts";

const NUM_RUNS = 300;

const STATUS: Record<AttemptResult, number> = {
  accepted: 202,
  accepted_then_hung: 202,
  replayed: 200,
  invalid: 400,
  mode_mismatch: 412,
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
  // The sender expects the other mode: 412, nothing accepted, no quota token, no draw.
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("wrong_mode" as const), k: fc.nat(5) }) },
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

async function issue(p: ReturnType<typeof createFakeProvider>, r: Req) {
  const k = key(r.k);
  if (r.kind === "invalid") return send(p, k, { ...message(k), to: "" });
  if (r.kind === "wrong_mode") {
    const other = p.ledger.config.mode === "keyed" ? "unkeyed" : "keyed";
    return send(p, k, message(k), { [EXPECTED_MODE_HEADER]: other });
  }
  return send(p, k, message(k, "sms", r.variant === 0 ? "Body A." : "Body B."));
}

type Scenario = typeof scenarioArb extends fc.Arbitrary<infer T> ? T : never;
type Seen = { status: number; body: unknown };

async function run({ mode, seed, chaos: { failures, ...rest }, batches }: Scenario) {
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
  const seen: Seen[] = [];
  for (const b of batches) {
    const responses = await Promise.all(b.requests.map((r) => issue(p, r)));
    for (const res of responses) seen.push({ status: res.status, body: await res.json() });
    c.advance(b.advanceMs);
  }
  const ledger = Ledger.parse(await (await p.app.request("/v1/ledger")).json());
  return { ledger, seen, planned: p.ledger.plannedReceipts() };
}

test(`ledger invariants hold for any send sequence (numRuns ${NUM_RUNS})`, async () => {
  await fc.assert(
    fc.asyncProperty(scenarioArb, async (scenario) => {
      const { mode, batches } = scenario;
      const { ledger, seen, planned } = await run(scenario);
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

      // Body by body: a 2xx is SendMessageAccepted naming an acceptance (replayed iff 200); any
      // other status is a SendMessageError naming a distinct attempt with exactly that result;
      // the "no new acceptance" pairs name an attempt without a providerMessageId.
      const bySeq = new Map(attempts.map((a) => [a.seq, a]));
      const named = new Set<number>();
      for (const s of seen) {
        if (s.status === 200 || s.status === 202) {
          const ok = SendMessageAccepted.parse(s.body);
          expect(ok.replayed).toBe(s.status === 200);
          expect(ids.has(ok.providerMessageId)).toBe(true);
          continue;
        }
        const err = SendMessageError.parse(s.body);
        expect(named.has(err.attemptSeq)).toBe(false);
        named.add(err.attemptSeq);
        const a = bySeq.get(err.attemptSeq);
        if (a === undefined) throw new Error(`attemptSeq ${err.attemptSeq} not in the ledger`);
        expect(STATUS[a.result]).toBe(s.status);
        const proving = (PROVES_NO_NEW_ACCEPTANCE as Record<number, string | undefined>)[s.status];
        if (proving !== undefined) {
          expect(err.error).toBe(proving);
          expect(a.providerMessageId).toBeNull();
          expect(ACCEPTING.has(a.result)).toBe(false);
        }
        if (a.result === "accepted_then_failed") {
          expect(ids.has(a.providerMessageId ?? "")).toBe(true);
        }
      }

      const perKey = new Map<string, number>();
      for (const a of acceptances)
        perKey.set(a.idempotencyKey, (perKey.get(a.idempotencyKey) ?? 0) + 1);
      if (mode === "keyed") {
        // The claim keyed mode supports: at most one acceptance per key.
        for (const n of perKey.values()) expect(n).toBeLessThanOrEqual(1);
        const first = new Map(acceptances.map((a) => [a.idempotencyKey, a.providerMessageId]));
        const acceptedAt = new Map(accepting.map((a) => [a.idempotencyKey ?? "", a.seq]));
        for (const a of attempts) {
          // A replay or a conflict needs an acceptance of its key by an earlier attempt.
          if (a.result === "replayed" || a.result === "key_conflict") {
            expect(acceptedAt.get(a.idempotencyKey ?? "") ?? Infinity).toBeLessThan(a.seq);
          }
          if (a.result === "replayed")
            expect(a.providerMessageId).toBe(first.get(a.idempotencyKey ?? ""));
        }
      } else {
        expect(byResult.get("replayed") ?? 0).toBe(0);
        expect(byResult.get("key_conflict") ?? 0).toBe(0);
        for (const [k, n] of perKey) {
          expect(n).toBe(accepting.filter((a) => a.idempotencyKey === k).length);
        }
      }
      // Receipts are planned only for acceptances that will get one, and each carries its
      // acceptance's clientReference and, if terminal, its terminalStatus.
      const byPmid = new Map(acceptances.map((a) => [a.providerMessageId, a]));
      for (const r of planned) {
        const a = byPmid.get(r.receipt.providerMessageId);
        if (a === undefined) throw new Error(`receipt for unknown ${r.receipt.providerMessageId}`);
        expect(a.terminalStatus).not.toBeNull();
        expect(r.receipt.clientReference).toBe(a.clientReference);
        if (r.receipt.sequence === 2) expect(r.receipt.status).toBe(a.terminalStatus);
      }
      expect(ledger.pendingReceipts).toBe(planned.length);

      // Same seed and the same requests: the same ledger, responses and receipt plan (D8).
      const again = await run(scenario);
      expect(again.ledger).toEqual(ledger);
      expect(again.seen).toEqual(seen);
      expect(again.planned).toEqual(planned);
    }),
    { numRuns: NUM_RUNS },
  );
});
