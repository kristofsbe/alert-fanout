// In-process tests of the HTTP surface (app.request, no network): one test per row of the
// response table in docs/fake-provider-contract.md, keyed/unkeyed deduplication, quota, control.
import { describe, expect, test } from "vite-plus/test";
import {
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
    const res = await send(p.app, k);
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
    const first = SendMessageAccepted.parse(await (await send(p.app, k)).json());
    const res = await send(p.app, k);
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
      const res = await send(p.app, k3, body, headers);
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
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message(k3)),
    });
    expect(res.status).toBe(400);
    const l = await ledgerOf(p);
    expect(l.attempts).toMatchObject([{ result: "invalid", idempotencyKey: null }]);
    expect(l.acceptances).toEqual([]);
  });

  test("400 records the raw clientReference when the body has one", async () => {
    const p = provider();
    await send(p.app, k3, { ...message(k3), to: "" });
    expect((await ledgerOf(p)).attempts[0]?.clientReference).toBe(k3);
  });

  test("409 key_conflict: keyed, same key with another payload, nothing accepted", async () => {
    const p = provider();
    const k = key(4);
    await send(p.app, k);
    const res = await send(p.app, k, message(k, "sms", "Another body."));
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
    expect((await send(p.app, key(10))).status).toBe(202);
    expect((await send(p.app, key(11))).status).toBe(202);
    const limited = await send(p.app, key(12));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect(SendMessageError.parse(await limited.json())).toEqual({
      error: "rate_limited",
      attemptSeq: 3,
      retryAfterSeconds: 1,
    });
    p.clock.advance(499);
    expect((await send(p.app, key(12))).status).toBe(429);
    p.clock.advance(1);
    expect((await send(p.app, key(12))).status).toBe(202);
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
    await send(p.app, key(13));
    const limited = await send(p.app, key(14));
    expect(limited.headers.get("retry-after")).toBe("4");
  });

  test("503 unavailable: failed before acceptance, nothing accepted", async () => {
    const p = provider({ chaos: { failBeforeAccept: 1 } });
    const res = await send(p.app, key(5));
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
    const res = await send(p.app, k);
    expect(res.status).toBe(500);
    expect(SendMessageError.parse(await res.json())).toEqual({ error: "internal", attemptSeq: 1 });
    const l = await ledgerOf(p);
    expect(results(l)).toEqual(["accepted_then_failed"]);
    expect(l.acceptances).toHaveLength(1);
    expect(l.attempts[0]?.providerMessageId).toBe(l.acceptances[0]?.providerMessageId);
    // A keyed retry after the ambiguous 500 replays the same acceptance.
    await control(p, { chaos: { failAfterAccept: 0 } });
    const retry = await send(p.app, k);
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
    const pending = send(p.app, key(7)).then((r) => {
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
    for (let i = 0; i < 20; i++) await send(p.app, key(100 + i));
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
    for (let i = 0; i < 5; i++) statuses.push((await send(p.app, k)).status);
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
    const responses = await Promise.all(Array.from({ length: 25 }, () => send(p.app, k)));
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
    void send(p.app, k);
    await new Promise((r) => setTimeout(r, 5));
    await control(p, { chaos: { hangAfterAccept: 0 } });
    expect((await send(p.app, k)).status).toBe(200);
    expect((await ledgerOf(p)).acceptances).toHaveLength(1);
  });

  test("unkeyed: duplicates are separate acceptances with the same clientReference", async () => {
    const p = provider({ mode: "unkeyed" });
    const k = key(23);
    const responses = await Promise.all([send(p.app, k), send(p.app, k), send(p.app, k)]);
    expect(responses.map((r) => r.status)).toEqual([202, 202, 202]);
    const changed = await send(p.app, k, message(k, "sms", "Another body."));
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
      await send(p.app, key(i % 7), i % 5 === 0 ? message(key(i % 7), "sms", "Other.") : undefined);
      await send(p.app, "nope");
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
    await send(p.app, key(30));
    await send(p.app, key(30));
    expect((await ledgerOf(p)).acceptances).toHaveLength(2);
    await control(p, { reset: true, mode: "keyed" });
    const l = await ledgerOf(p);
    expect(l).toMatchObject({ mode: "keyed", attempts: [], acceptances: [], pendingReceipts: 0 });
    // Ids never repeat after a reset (a receiver would drop a reused receiptId).
    const after = SendMessageAccepted.parse(await (await send(p.app, key(30))).json());
    expect(after.providerMessageId).not.toBe("pm-sms-1-0-1");
  });

  test("control: a new seed replays like a fresh provider with that seed", async () => {
    const chaos = { failAfterAccept: 0.3, noReceipt: 0.3, terminalFailed: 0.5 };
    const a = provider({ seed: 1, chaos });
    const b = provider({ seed: 99, chaos });
    await control(a, { seed: 99, reset: true });
    for (let i = 0; i < 20; i++) {
      await send(a.app, key(i));
      await send(b.app, key(i));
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
    await send(p.app, key(40));
    const before = p.ledger.plannedReceipts().map((r) => r.receipt.receiptId);
    await control(p, { reset: true });
    await send(p.app, key(40));
    const after = p.ledger.plannedReceipts().map((r) => r.receipt.receiptId);
    expect(after).toHaveLength(2);
    expect(after.filter((id) => before.includes(id))).toEqual([]);
  });
});
