// In-process tests of the HTTP surface (app.request, no network): one test per row of the
// response table in docs/fake-provider-contract.md, keyed/unkeyed deduplication, quota, control.
import { describe, expect, test } from "vite-plus/test";
import {
  EXPECTED_MODE_HEADER,
  Ledger,
  SendMessageAccepted,
  SendMessageError,
  type ControlRequest,
} from "../../contracts/fake-provider.ts";
import { createFakeProvider, type FakeProviderOptions } from "./app.ts";
import { clock, key, message, send } from "./test-support.ts";

function provider(overrides: Partial<FakeProviderOptions> = {}) {
  const c = clock();
  const sleeps: number[] = [];
  const p = createFakeProvider({
    channel: "sms",
    mode: "keyed",
    seed: 1,
    now: c.now,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    ...overrides,
  });
  return { ...p, clock: c, sleeps };
}

async function ledgerOf(p: ReturnType<typeof provider>): Promise<Ledger> {
  const res = await p.app.request("/v1/ledger");
  expect(res.status).toBe(200);
  return Ledger.parse(await res.json());
}

function control(p: ReturnType<typeof provider>, body: ControlRequest | string) {
  return p.app.request("/v1/_control", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const results = (l: Ledger) => l.attempts.map((a) => a.result);

describe("response table", () => {
  test("202: accepted, one acceptance and an `accepted` attempt", async () => {
    const p = provider();
    const k = key(1);
    const res = await send(p, k);
    expect(res.status).toBe(202);
    const body = SendMessageAccepted.parse(await res.json());
    expect(body.replayed).toBe(false);
    const l = await ledgerOf(p);
    expect(results(l)).toEqual(["accepted"]);
    expect(l.acceptances).toHaveLength(1);
    expect(l.acceptances[0]).toMatchObject({
      providerMessageId: body.providerMessageId,
      idempotencyKey: k,
      clientReference: k,
      channel: "sms",
    });
    expect(l.attempts[0]?.providerMessageId).toBe(body.providerMessageId);
  });

  test("200 replayed: keyed duplicate returns the first providerMessageId, no new acceptance", async () => {
    const p = provider();
    const k = key(2);
    const first = SendMessageAccepted.parse(await (await send(p, k)).json());
    const res = await send(p, k);
    expect(res.status).toBe(200);
    const again = SendMessageAccepted.parse(await res.json());
    expect(again).toEqual({ ...first, replayed: true });
    const l = await ledgerOf(p);
    expect(results(l)).toEqual(["accepted", "replayed"]);
    expect(l.acceptances).toHaveLength(1);
    expect(l.attempts[1]?.providerMessageId).toBe(first.providerMessageId);
  });

  const k3 = key(3);
  const badRequests: [string, () => { body: unknown; headers?: Record<string, string> }][] = [
    [
      "Idempotency-Key not 64 hex",
      () => ({ body: message(k3), headers: { "idempotency-key": "ABC" } }),
    ],
    ["body not JSON", () => ({ body: '{"channel": ' })],
    ["body fails the schema", () => ({ body: { ...message(k3), to: "" } })],
    ["unknown field (strict)", () => ({ body: { ...message(k3), priority: "high" } })],
    [
      "clientReference not a delivery key",
      () => ({ body: { ...message(k3), clientReference: "x" } }),
    ],
    ["channel of another provider", () => ({ body: message(k3, "email") })],
    ["non-JSON content type", () => ({ body: "hello", headers: { "content-type": "text/plain" } })],
  ];
  for (const [name, make] of badRequests) {
    test(`400 invalid_request: ${name}, attempt \`invalid\`, nothing accepted`, async () => {
      const p = provider();
      const { body, headers } = make();
      const res = await send(p, k3, body, headers);
      expect(res.status).toBe(400);
      expect(SendMessageError.parse(await res.json())).toEqual({
        error: "invalid_request",
        attemptSeq: 1,
      });
      const l = await ledgerOf(p);
      expect(results(l)).toEqual(["invalid"]);
      expect(l.acceptances).toEqual([]);
    });
  }

  test("400 invalid_request: missing Idempotency-Key", async () => {
    const p = provider();
    const res = await p.app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", [EXPECTED_MODE_HEADER]: "keyed" },
      body: JSON.stringify(message(k3)),
    });
    expect(res.status).toBe(400);
    const l = await ledgerOf(p);
    expect(l.attempts).toMatchObject([{ result: "invalid", idempotencyKey: null }]);
    expect(l.acceptances).toEqual([]);
  });

  describe("412 mode_mismatch: the sender's expected mode must be the live mode", () => {
    const k = key(30);
    const cases: [string, Record<string, string>][] = [
      ["keyed sender, unkeyed provider", { [EXPECTED_MODE_HEADER]: "keyed" }],
      ["not a mode", { [EXPECTED_MODE_HEADER]: "KEYED" }],
      ["empty", { [EXPECTED_MODE_HEADER]: "" }],
    ];
    for (const [name, headers] of cases) {
      test(`${name}: attempt \`mode_mismatch\`, nothing accepted, no receipt`, async () => {
        const p = provider({ mode: "unkeyed" });
        const res = await send(p, k, message(k), headers);
        expect(res.status).toBe(412);
        expect(SendMessageError.parse(await res.json())).toEqual({
          error: "mode_mismatch",
          attemptSeq: 1,
          providerMode: "unkeyed",
        });
        const l = await ledgerOf(p);
        expect(l.attempts).toMatchObject([{ result: "mode_mismatch", idempotencyKey: k }]);
        expect(l.acceptances).toEqual([]);
        expect(l.pendingReceipts).toBe(0);
      });
    }

    test("missing header: rejected (fail closed)", async () => {
      const p = provider({ mode: "keyed" });
      const res = await p.app.request("/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": k },
        body: JSON.stringify(message(k)),
      });
      expect(res.status).toBe(412);
      expect(SendMessageError.parse(await res.json())).toMatchObject({ error: "mode_mismatch" });
      const l = await ledgerOf(p);
      expect(results(l)).toEqual(["mode_mismatch"]);
      expect(l.acceptances).toEqual([]);
    });

    test("checked before the body and the quota", async () => {
      const p = provider({ mode: "keyed", chaos: { ratePerSecond: 1, burst: 1 } });
      const wrong = { [EXPECTED_MODE_HEADER]: "unkeyed" };
      expect((await send(p, k, '{"channel": ', wrong)).status).toBe(412);
      expect((await send(p, k, message(k), wrong)).status).toBe(412);
      // The one quota token is still there.
      expect((await send(p, k)).status).toBe(202);
      expect(results(await ledgerOf(p))).toEqual(["mode_mismatch", "mode_mismatch", "accepted"]);
    });

    test("follows the live mode after a control change", async () => {
      const p = provider({ mode: "keyed" });
      expect((await send(p, k, message(k), { [EXPECTED_MODE_HEADER]: "keyed" })).status).toBe(202);
      await control(p, { mode: "unkeyed" });
      const res = await send(p, k, message(k), { [EXPECTED_MODE_HEADER]: "keyed" });
      expect(res.status).toBe(412);
      const l = await ledgerOf(p);
      expect(results(l)).toEqual(["accepted", "mode_mismatch"]);
      expect(l.acceptances).toHaveLength(1);
    });
  });

  test("400 records the raw clientReference when the body has one", async () => {
    const p = provider();
    await send(p, k3, { ...message(k3), to: "" });
    expect((await ledgerOf(p)).attempts[0]?.clientReference).toBe(k3);
  });

  test("409 key_conflict: keyed, same key with another payload, nothing accepted", async () => {
    const p = provider();
    const k = key(4);
    await send(p, k);
    const res = await send(p, k, message(k, "sms", "Another body."));
    expect(res.status).toBe(409);
    expect(SendMessageError.parse(await res.json())).toEqual({
      error: "key_conflict",
      attemptSeq: 2,
    });
    const l = await ledgerOf(p);
    expect(results(l)).toEqual(["accepted", "key_conflict"]);
    expect(l.acceptances).toHaveLength(1);
    expect(l.attempts[1]?.providerMessageId).toBeNull();
  });

  test("429 rate_limited with Retry-After over the quota; a token refills after 1/rate s", async () => {
    const p = provider({ chaos: { ratePerSecond: 2, burst: 2 } });
    expect((await send(p, key(10))).status).toBe(202);
    expect((await send(p, key(11))).status).toBe(202);
    const limited = await send(p, key(12));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect(SendMessageError.parse(await limited.json())).toEqual({
      error: "rate_limited",
      attemptSeq: 3,
      retryAfterSeconds: 1,
    });
    p.clock.advance(499);
    expect((await send(p, key(12))).status).toBe(429);
    p.clock.advance(1);
    expect((await send(p, key(12))).status).toBe(202);
    const l = await ledgerOf(p);
    expect(results(l)).toEqual([
      "accepted",
      "accepted",
      "rate_limited",
      "rate_limited",
      "accepted",
    ]);
    expect(l.acceptances).toHaveLength(3);
  });

  test("429 Retry-After rounds up to whole seconds at a low rate", async () => {
    const p = provider({ chaos: { ratePerSecond: 0.25, burst: 1 } });
    await send(p, key(13));
    const limited = await send(p, key(14));
    expect(limited.headers.get("retry-after")).toBe("4");
  });

  test("503 unavailable: failed before acceptance, nothing accepted", async () => {
    const p = provider({ chaos: { failBeforeAccept: 1 } });
    const res = await send(p, key(5));
    expect(res.status).toBe(503);
    expect(SendMessageError.parse(await res.json())).toEqual({
      error: "unavailable",
      attemptSeq: 1,
    });
    const l = await ledgerOf(p);
    expect(results(l)).toEqual(["failed_before_accept"]);
    expect(l.acceptances).toEqual([]);
    expect(l.pendingReceipts).toBe(0);
  });

  test("500 internal: ambiguous, the acceptance is recorded", async () => {
    const p = provider({ chaos: { failAfterAccept: 1 } });
    const k = key(6);
    const res = await send(p, k);
    expect(res.status).toBe(500);
    expect(SendMessageError.parse(await res.json())).toEqual({ error: "internal", attemptSeq: 1 });
    const l = await ledgerOf(p);
    expect(results(l)).toEqual(["accepted_then_failed"]);
    expect(l.acceptances).toHaveLength(1);
    expect(l.attempts[0]?.providerMessageId).toBe(l.acceptances[0]?.providerMessageId);
    // A keyed retry after the ambiguous 500 replays the same acceptance.
    await control(p, { chaos: { failAfterAccept: 0 } });
    const retry = await send(p, k);
    expect(retry.status).toBe(200);
  });

  test("no response before the timeout: acceptance recorded while the response is held", async () => {
    let release = () => {};
    const held: number[] = [];
    const p = provider({
      chaos: { hangAfterAccept: 1, hangMs: 60_000, latencyMs: { min: 7, max: 7 } },
      sleep: (ms) => {
        held.push(ms);
        return new Promise<void>((r) => (release = r));
      },
    });
    let settled = false;
    const pending = send(p, key(7)).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    expect(held).toEqual([60_007]);
    const l = await ledgerOf(p);
    expect(results(l)).toEqual(["accepted_then_hung"]);
    expect(l.acceptances).toHaveLength(1);
    release();
    expect((await pending).status).toBe(202);
  });

  test("latency is drawn from latencyMs and waited before every drawn response", async () => {
    const p = provider({ chaos: { latencyMs: { min: 20, max: 30 } } });
    for (let i = 0; i < 20; i++) await send(p, key(100 + i));
    expect(p.sleeps).toHaveLength(20);
    expect(p.sleeps.every((ms) => ms >= 20 && ms <= 30)).toBe(true);
    expect(new Set(p.sleeps).size).toBeGreaterThan(1);
  });
});

describe("deduplication", () => {
  test("keyed, sequential: n sends of one key -> one acceptance, n-1 replayed", async () => {
    const p = provider();
    const k = key(20);
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await send(p, k)).status);
    expect(statuses).toEqual([202, 200, 200, 200, 200]);
    const l = await ledgerOf(p);
    expect(l.acceptances).toHaveLength(1);
    expect(results(l).filter((r) => r === "replayed")).toHaveLength(4);
  });

  test("keyed, concurrent: 25 simultaneous sends of one key -> one acceptance", async () => {
    // A real timer in sleep lets the requests interleave around their awaits.
    const p = provider({
      chaos: { latencyMs: { min: 0, max: 5 } },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    const k = key(21);
    const responses = await Promise.all(Array.from({ length: 25 }, () => send(p, k)));
    const bodies = await Promise.all(
      responses.map(async (r) => SendMessageAccepted.parse(await r.json())),
    );
    expect(responses.filter((r) => r.status === 202)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(24);
    expect(new Set(bodies.map((b) => b.providerMessageId)).size).toBe(1);
    const l = await ledgerOf(p);
    expect(l.acceptances).toHaveLength(1);
    expect(results(l).filter((r) => r === "replayed")).toHaveLength(24);
  });

  test("keyed: a retry while the first response is still held is replayed", async () => {
    let calls = 0;
    const p = provider({
      chaos: { hangAfterAccept: 1, hangMs: 60_000 },
      sleep: () => (calls++ === 0 ? new Promise<void>(() => {}) : Promise.resolve()),
    });
    const k = key(22);
    void send(p, k);
    await new Promise((r) => setTimeout(r, 5));
    await control(p, { chaos: { hangAfterAccept: 0 } });
    expect((await send(p, k)).status).toBe(200);
    expect((await ledgerOf(p)).acceptances).toHaveLength(1);
  });

  test("unkeyed: duplicates are separate acceptances with the same clientReference", async () => {
    const p = provider({ mode: "unkeyed" });
    const k = key(23);
    const responses = await Promise.all([send(p, k), send(p, k), send(p, k)]);
    expect(responses.map((r) => r.status)).toEqual([202, 202, 202]);
    const changed = await send(p, k, message(k, "sms", "Another body."));
    expect(changed.status).toBe(202);
    const l = await ledgerOf(p);
    expect(l.acceptances).toHaveLength(4);
    expect(new Set(l.acceptances.map((a) => a.providerMessageId)).size).toBe(4);
    expect(l.acceptances.every((a) => a.clientReference === k && a.idempotencyKey === k)).toBe(
      true,
    );
    expect(results(l)).toEqual(["accepted", "accepted", "accepted", "accepted"]);
  });
});

describe("ledger, control, health", () => {
  test("GET /v1/ledger validates against the contract's Ledger schema after a mixed run", async () => {
    const p = provider({
      chaos: {
        failBeforeAccept: 0.2,
        failAfterAccept: 0.2,
        noReceipt: 0.2,
        terminalFailed: 0.5,
        duplicateReceipt: 0.5,
        reorderReceipts: 0.5,
        ratePerSecond: 5,
        burst: 5,
      },
    });
    for (let i = 0; i < 30; i++) {
      await send(p, key(i % 7), i % 5 === 0 ? message(key(i % 7), "sms", "Other.") : undefined);
      await send(p, "nope");
      p.clock.advance(100);
    }
    const res = await p.app.request("/v1/ledger");
    const l = Ledger.parse(await res.json());
    expect(l.attempts.map((a) => a.seq)).toEqual(l.attempts.map((_, i) => i + 1));
    expect(new Set(results(l)).size).toBeGreaterThanOrEqual(5);
    expect(l).toMatchObject({ mode: "keyed", channel: "sms", seed: 1 });
  });

  test("health", async () => {
    const p = provider({ channel: "push", mode: "unkeyed" });
    const res = await p.app.request("/v1/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", channel: "push", mode: "unkeyed" });
  });

  test("control: invalid body -> 400, nothing changes", async () => {
    const p = provider();
    expect((await control(p, "{")).status).toBe(400);
    expect((await control(p, JSON.stringify({ mode: "fifo" }))).status).toBe(400);
    expect((await control(p, JSON.stringify({ chaos: { noReceipt: 2 } }))).status).toBe(400);
    expect((await control(p, JSON.stringify({ unknown: true }))).status).toBe(400);
    // The merged config is validated: each override alone is in range, the result is not.
    const bad: ControlRequest[] = [
      { chaos: { failBeforeAccept: 0.6, failAfterAccept: 0.3, hangAfterAccept: 0.2 } },
      { chaos: { hangAfterAccept: 0.5, hangMs: 0 } },
      { chaos: { latencyMs: { min: 5, max: 1 } } },
      { chaos: { receiptDelayMs: { min: 50, max: 10 } } },
      { mode: "unkeyed", chaos: { noReceipt: 0.5, failAfterAccept: 1, failBeforeAccept: 0.1 } },
    ];
    for (const body of bad) {
      const res = await control(p, body);
      expect(res.status).toBe(400);
      const err = (await res.json()) as { error: string; issues: { path: string }[] };
      expect(err.error).toBe("invalid_request");
      expect(err.issues.every((i) => i.path.startsWith("chaos"))).toBe(true);
    }
    expect((await control(p, { chaos: { failBeforeAccept: 0.6 } })).status).toBe(200);
    expect((await control(p, { chaos: { failAfterAccept: 0.6 } })).status).toBe(400);
    expect(p.ledger.config.mode).toBe("keyed");
    expect(p.ledger.config.chaos.failAfterAccept).toBe(0);
    expect((await ledgerOf(p)).attempts).toEqual([]);
    expect(p.ledger.config.chaos.noReceipt).toBe(0);
  });

  test("control: mode, chaos merge, receiptUrl, pause, reset", async () => {
    const p = provider();
    const res = await control(p, {
      mode: "unkeyed",
      chaos: { noReceipt: 0.5 },
      receiptUrl: "http://127.0.0.1:9/receipts/sms",
      receiptsPaused: true,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      mode: "unkeyed",
      receiptsPaused: true,
      receiptUrl: "http://127.0.0.1:9/receipts/sms",
      chaos: { noReceipt: 0.5, burst: 10_000 },
      pendingReceipts: 0,
    });
    await send(p, key(30));
    await send(p, key(30));
    expect((await ledgerOf(p)).acceptances).toHaveLength(2);
    await control(p, { reset: true, mode: "keyed" });
    const l = await ledgerOf(p);
    expect(l).toMatchObject({ mode: "keyed", attempts: [], acceptances: [], pendingReceipts: 0 });
    // Ids never repeat after a reset (a receiver would drop a reused receiptId).
    const after = SendMessageAccepted.parse(await (await send(p, key(30))).json());
    expect(after.providerMessageId).not.toBe("pm-sms-1-0-1");
  });

  test("control: a new seed replays like a fresh provider with that seed", async () => {
    const chaos = { failAfterAccept: 0.3, noReceipt: 0.3, terminalFailed: 0.5 };
    const a = provider({ seed: 1, chaos });
    const b = provider({ seed: 99, chaos });
    await control(a, { seed: 99, reset: true });
    for (let i = 0; i < 20; i++) {
      await send(a, key(i));
      await send(b, key(i));
    }
    const strip = (l: Ledger) => l.acceptances.map((x) => [x.terminalStatus, x.clientReference]);
    expect(strip(await ledgerOf(a))).toEqual(strip(await ledgerOf(b)));
    expect(results(await ledgerOf(a))).toEqual(results(await ledgerOf(b)));
  });

  test("unknown route -> 404 without attemptSeq (never parses as SendMessageError)", async () => {
    const p = provider();
    const res = await p.app.request("/v1/nope");
    expect(res.status).toBe(404);
    expect(SendMessageError.safeParse(await res.json()).success).toBe(false);
  });

  test("an invalid initial chaos config is rejected at construction", () => {
    expect(() => provider({ chaos: { hangAfterAccept: 0.1, hangMs: 0 } })).toThrow(/hangMs/);
  });

  test("receipt ids stay unique across a reset", async () => {
    const p = provider();
    await send(p, key(40));
    const before = p.ledger.plannedReceipts().map((r) => r.receipt.receiptId);
    await control(p, { reset: true });
    await send(p, key(40));
    const after = p.ledger.plannedReceipts().map((r) => r.receipt.receiptId);
    expect(after).toHaveLength(2);
    expect(after.filter((id) => before.includes(id))).toEqual([]);
  });
});

// Adversarial cases from review: every response is checked against the ledger by its body,
// not only by its status.
describe("adversarial", () => {
  type Checked = { status: number; providerMessageId?: string; attemptSeq?: number };

  /** Asserts one response's status/body pair against the ledger and returns what it named. */
  async function check(res: Response, l: Ledger): Promise<Checked> {
    const body: unknown = await res.json();
    const bySeq = new Map(l.attempts.map((a) => [a.seq, a]));
    const ids = new Set(l.acceptances.map((a) => a.providerMessageId));
    if (res.status === 200 || res.status === 202) {
      const ok = SendMessageAccepted.parse(body);
      expect(ok.replayed).toBe(res.status === 200);
      expect(ids.has(ok.providerMessageId)).toBe(true);
      return { status: res.status, providerMessageId: ok.providerMessageId };
    }
    const err = SendMessageError.parse(body);
    const a = bySeq.get(err.attemptSeq);
    const expected: Record<number, [string, string]> = {
      400: ["invalid_request", "invalid"],
      409: ["key_conflict", "key_conflict"],
      429: ["rate_limited", "rate_limited"],
      503: ["unavailable", "failed_before_accept"],
      500: ["internal", "accepted_then_failed"],
    };
    const [error, result] = expected[res.status] ?? ["?", "?"];
    expect(err.error).toBe(error);
    expect(a?.result).toBe(result);
    if (res.status === 500) expect(ids.has(a?.providerMessageId ?? "")).toBe(true);
    else expect(a?.providerMessageId).toBeNull();
    return { status: res.status, attemptSeq: err.attemptSeq };
  }

  test("keyed: 60 concurrent sends of one key under every failure -> one acceptance, every 2xx names it", async () => {
    let resolveHang = () => {};
    const hung = new Promise<void>((r) => (resolveHang = r));
    const p = provider({
      seed: 3,
      chaos: {
        failBeforeAccept: 0.3,
        failAfterAccept: 0.3,
        hangAfterAccept: 0.3,
        hangMs: 60_000,
        latencyMs: { min: 0, max: 3 },
        ratePerSecond: 1,
        burst: 50,
      },
      // Hung responses are held until every other request has answered.
      sleep: (ms) => (ms >= 60_000 ? hung : new Promise<void>((r) => setTimeout(r, ms))),
    });
    const k = key(50);
    const pending = Array.from({ length: 60 }, () => send(p, k));
    await new Promise((r) => setTimeout(r, 30));
    resolveHang();
    const responses = await Promise.all(pending);
    const l = await ledgerOf(p);
    const seen = [];
    for (const r of responses) seen.push(await check(r, l));
    expect(l.attempts).toHaveLength(60);
    expect(l.acceptances).toHaveLength(1);
    const statuses = new Set(seen.map((s) => s.status));
    for (const s of [200, 429, 503]) expect(statuses.has(s)).toBe(true);
    expect(statuses.has(409)).toBe(false);
    const named = new Set(seen.flatMap((s) => s.providerMessageId ?? []));
    expect([...named]).toEqual([l.acceptances[0]?.providerMessageId]);
    expect(new Set(seen.flatMap((s) => s.attemptSeq ?? [])).size).toBe(
      seen.filter((s) => s.attemptSeq !== undefined).length,
    );
  });

  test("keyed: concurrent sends of one key with two payloads -> one acceptance, the other payload only gets 409", async () => {
    const p = provider({
      chaos: { latencyMs: { min: 0, max: 3 } },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    const k = key(51);
    const bodies = Array.from({ length: 30 }, (_, i) => message(k, "sms", i % 2 ? "B." : "A."));
    const responses = await Promise.all(bodies.map((b) => send(p, k, b)));
    const l = await ledgerOf(p);
    expect(l.acceptances).toHaveLength(1);
    const seen = [];
    for (const r of responses) seen.push(await check(r, l));
    const okBodies = new Set(seen.flatMap((s, i) => (s.status < 300 ? [bodies[i]?.body] : [])));
    const conflictBodies = new Set(
      seen.flatMap((s, i) => (s.status === 409 ? [bodies[i]?.body] : [])),
    );
    expect(okBodies.size).toBe(1);
    expect(conflictBodies.size).toBe(1);
    expect([...okBodies][0]).not.toBe([...conflictBodies][0]);
    expect(seen.filter((s) => s.status === 409)).toHaveLength(15);
  });

  test("unkeyed: n concurrent sends of one key are n acceptances, never a replay", async () => {
    const p = provider({
      mode: "unkeyed",
      chaos: { latencyMs: { min: 0, max: 3 } },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    const k = key(52);
    const responses = await Promise.all(Array.from({ length: 20 }, () => send(p, k)));
    const l = await ledgerOf(p);
    const seen = [];
    for (const r of responses) seen.push(await check(r, l));
    expect(seen.every((s) => s.status === 202)).toBe(true);
    expect(new Set(seen.map((s) => s.providerMessageId)).size).toBe(20);
    expect(l.acceptances).toHaveLength(20);
  });

  const k53 = key(53);
  const hostile: [string, { body: unknown; headers?: Record<string, string> }][] = [
    [
      "uppercase 64-hex Idempotency-Key",
      { body: message(k53), headers: { "idempotency-key": k53.toUpperCase() } },
    ],
    [
      "63-hex Idempotency-Key",
      { body: message(k53), headers: { "idempotency-key": k53.slice(1) } },
    ],
    [
      "two keys in one header",
      { body: message(k53), headers: { "idempotency-key": `${k53}, ${k53}` } },
    ],
    ["1 MB message body", { body: { ...message(k53), body: "x".repeat(1_000_000) } }],
    ["1 MB `to`", { body: { ...message(k53), to: "x".repeat(1_000_000) } }],
    ["JSON array", { body: [message(k53)] }],
    ["JSON null", { body: "null" }],
    ["JSON string", { body: '"hello"' }],
    ["empty body", { body: "" }],
    ["channel missing", { body: { ...message(k53), channel: undefined } }],
    ["__proto__ field", { body: `{"__proto__":{"x":1},${JSON.stringify(message(k53)).slice(1)}` }],
  ];
  for (const [name, { body, headers }] of hostile) {
    test(`400 invalid_request with attemptSeq, nothing accepted: ${name}`, async () => {
      const p = provider();
      const res = await send(p, k53, body, headers);
      const l = await ledgerOf(p);
      expect(await check(res, l)).toEqual({ status: 400, attemptSeq: 1 });
      expect(results(l)).toEqual(["invalid"]);
      expect(l.acceptances).toEqual([]);
    });
  }

  test("a JSON content type with parameters is still JSON", async () => {
    const p = provider();
    const res = await send(p, k53, message(k53), {
      "content-type": "application/json; charset=utf-8",
    });
    expect(res.status).toBe(202);
  });

  test("clientReference other than the key (contract silent): accepted, and the ledger keeps both", async () => {
    const p = provider();
    const k = key(54);
    const other = key(55);
    const res = await send(p, k, { ...message(k), clientReference: other });
    expect(res.status).toBe(202);
    const l = await ledgerOf(p);
    expect(l.acceptances[0]).toMatchObject({ idempotencyKey: k, clientReference: other });
    expect(l.attempts[0]).toMatchObject({ idempotencyKey: k, clientReference: other });
    expect(p.ledger.plannedReceipts().every((r) => r.receipt.clientReference === other)).toBe(true);
    // Keyed: the same key with the matching clientReference is another payload.
    expect((await send(p, k)).status).toBe(409);
  });

  test("a payload that is equal after parsing is a replay, whatever its JSON formatting", async () => {
    const p = provider();
    const k = key(56);
    const m = message(k);
    expect((await send(p, k, m)).status).toBe(202);
    const reordered = JSON.stringify({
      clientReference: m.clientReference,
      body: m.body,
      title: m.title,
      to: m.to,
      channel: m.channel,
    });
    expect((await send(p, k, ` ${reordered} `)).status).toBe(200);
  });

  test("control errors never parse as SendMessageError and never add an attempt", async () => {
    const p = provider();
    for (const body of [
      "{",
      "[]",
      "null",
      JSON.stringify({ seed: 1.5 }),
      JSON.stringify({ receiptUrl: "nope" }),
    ]) {
      const res = await control(p, body);
      expect(res.status).toBe(400);
      expect(SendMessageError.safeParse(await res.json()).success).toBe(false);
    }
    expect((await ledgerOf(p)).attempts).toEqual([]);
  });
});
