// The provider client against the in-process fake provider (app.request, no network): every row
// of the response table in docs/fake-provider-contract.md classifies as core/provider-result.ts
// says, plus what an intermediary or a dead connection can produce.
import { describe, expect, test } from "vite-plus/test";
import { EXPECTED_MODE_HEADER, type ProviderMode } from "../../contracts/fake-provider.ts";
import { deliveryKey } from "../../core/key.ts";
import { classifyProviderResult } from "../../core/provider-result.ts";
import { createFakeProvider } from "../../app/fake-provider/app.ts";
import type { ChaosPatch } from "../../app/fake-provider/ledger.ts";
import {
  createProviderClient,
  ProviderUnavailableError,
  type Fetch,
  type ProviderMessage,
} from "./client.ts";

const T0 = Date.UTC(2026, 0, 1);
const BASE = "http://provider.test";
const TIMEOUT = { timeoutMs: 1_000 };

const key = (n: number) =>
  deliveryKey(
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    "10000000-0000-4000-8000-000000000001",
    "sms",
  );
const message = (body = "Test alert body."): ProviderMessage => ({
  channel: "sms",
  to: "+32000000000",
  title: "Test alert",
  body,
});

function setup(
  mode: ProviderMode = "keyed",
  chaos: ChaosPatch = {},
  hang = false,
  expectedMode: ProviderMode = mode,
) {
  const provider = createFakeProvider({
    channel: "sms",
    mode,
    seed: 1,
    chaos,
    now: () => T0,
    // `hang`: the held response never comes back, as with hangAfterAccept against a real client.
    sleep: (ms) => (hang && ms > 0 ? new Promise<void>(() => {}) : Promise.resolve()),
  });
  const seen: Request[] = [];
  const inProcess: Fetch = async (url, init) => {
    seen.push(new Request(url, init));
    return provider.app.request(url, init);
  };
  const client = createProviderClient({ baseUrl: BASE, expectedMode, fetch: inProcess });
  return { provider, seen, client };
}

describe("contract rows", () => {
  test("202 accepted -> accepted, with the providerMessageId", async () => {
    const { client, provider } = setup();
    const r = await client.send(key(1), message(), TIMEOUT);
    expect(r.result).toEqual({
      kind: "response",
      status: 202,
      body: { kind: "accepted", replayed: false },
    });
    expect(classifyProviderResult(r.result)).toBe("accepted");
    expect(r.providerMessageId).toBe(provider.ledger.snapshot().acceptances[0]?.providerMessageId);
  });

  test("200 replayed (keyed) -> accepted, with the first providerMessageId", async () => {
    const { client } = setup("keyed");
    const first = await client.send(key(1), message(), TIMEOUT);
    const again = await client.send(key(1), message(), TIMEOUT);
    expect(again.result).toMatchObject({ status: 200, body: { kind: "accepted", replayed: true } });
    expect(classifyProviderResult(again.result)).toBe("accepted");
    expect(again.providerMessageId).toBe(first.providerMessageId);
  });

  test("400 invalid_request -> definite_reject", async () => {
    const { client } = setup();
    const r = await client.send(key(1), { ...message(), title: "" }, TIMEOUT);
    expect(r.result).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    expect(classifyProviderResult(r.result)).toBe("definite_reject");
    expect(r.providerMessageId).toBeNull();
  });

  test("409 key_conflict (keyed, other payload) -> key_conflict", async () => {
    const { client } = setup("keyed");
    await client.send(key(1), message(), TIMEOUT);
    const r = await client.send(key(1), message("Another body."), TIMEOUT);
    expect(r.result).toMatchObject({ status: 409, body: { error: "key_conflict" } });
    expect(classifyProviderResult(r.result)).toBe("key_conflict");
  });

  test("429 rate_limited -> retryable, with retryAfterSeconds", async () => {
    const { client } = setup("keyed", { ratePerSecond: 1, burst: 1 });
    await client.send(key(1), message(), TIMEOUT);
    const r = await client.send(key(2), message(), TIMEOUT);
    expect(r.result).toMatchObject({ status: 429, body: { error: "rate_limited" } });
    expect(classifyProviderResult(r.result)).toBe("retryable");
    expect(r.retryAfterSeconds).toBeGreaterThan(0);
  });

  test("503 unavailable -> retryable", async () => {
    const { client } = setup("keyed", { failBeforeAccept: 1 });
    const r = await client.send(key(1), message(), TIMEOUT);
    expect(r.result).toMatchObject({ status: 503, body: { error: "unavailable" } });
    expect(classifyProviderResult(r.result)).toBe("retryable");
  });

  test("500 internal (accepted, then failed) -> ambiguous", async () => {
    const { client, provider } = setup("unkeyed", { failAfterAccept: 1 });
    const r = await client.send(key(1), message(), TIMEOUT);
    expect(r.result).toMatchObject({ status: 500, body: { error: "internal" } });
    expect(classifyProviderResult(r.result)).toBe("ambiguous");
    expect(provider.ledger.snapshot().acceptances).toHaveLength(1);
  });

  test("412 mode_mismatch (keyed sender, unkeyed provider) -> mode_mismatch, nothing accepted", async () => {
    const { client, provider } = setup("unkeyed", {}, false, "keyed");
    const r = await client.send(key(1), message(), TIMEOUT);
    expect(r.result).toEqual({
      kind: "response",
      status: 412,
      body: { kind: "error", error: "mode_mismatch" },
    });
    expect(classifyProviderResult(r.result)).toBe("mode_mismatch");
    expect(r).toMatchObject({ providerMessageId: null, retryAfterSeconds: null });
    expect(r.providerMode).toBe("unkeyed");
    const l = provider.ledger.snapshot();
    expect(l.attempts.map((a) => a.result)).toEqual(["mode_mismatch"]);
    expect(l.acceptances).toEqual([]);
  });

  test("a hang beyond timeoutMs (accepted, response held) -> ambiguous timeout", async () => {
    const { client, provider } = setup("unkeyed", { hangAfterAccept: 1 }, true);
    const started = Date.now();
    const r = await client.send(key(1), message(), { timeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(r.result).toEqual({ kind: "network_error", error: "timeout" });
    expect(classifyProviderResult(r.result)).toBe("ambiguous");
    expect(provider.ledger.snapshot().acceptances).toHaveLength(1);
  });
});

describe("what the contract does not cover", () => {
  const stub = (res: () => Promise<Response>) =>
    createProviderClient({ baseUrl: BASE, expectedMode: "keyed", fetch: () => res() });

  test("a load balancer's 503 HTML page is ambiguous, not retryable", async () => {
    const client = stub(
      async () =>
        new Response("<html><body><h1>503 Service Unavailable</h1></body></html>", {
          status: 503,
          headers: { "content-type": "text/html" },
        }),
    );
    const r = await client.send(key(1), message(), TIMEOUT);
    expect(r.result).toEqual({ kind: "response", status: 503, body: { kind: "unparseable" } });
    expect(classifyProviderResult(r.result)).toBe("ambiguous");
  });

  test("a 503 JSON body without attemptSeq is not a contract error -> ambiguous", async () => {
    const client = stub(async () => Response.json({ error: "unavailable" }, { status: 503 }));
    const r = await client.send(key(1), message(), TIMEOUT);
    expect(classifyProviderResult(r.result)).toBe("ambiguous");
  });

  test("a 412 without a contract body is ambiguous, not mode_mismatch", async () => {
    const client = stub(async () => new Response("Precondition Failed", { status: 412 }));
    const r = await client.send(key(1), message(), TIMEOUT);
    expect(classifyProviderResult(r.result)).toBe("ambiguous");
    expect(r.providerMode).toBeNull();
  });

  test("a reset connection -> ambiguous reset", async () => {
    const client = stub(() => Promise.reject(new TypeError("fetch failed")));
    const r = await client.send(key(1), message(), TIMEOUT);
    expect(r.result).toEqual({ kind: "network_error", error: "reset" });
    expect(classifyProviderResult(r.result)).toBe("ambiguous");
  });

  test("a body that stalls after the headers -> ambiguous timeout", async () => {
    const client = stub(async () => new Response(new ReadableStream({ start() {} })));
    const r = await client.send(key(1), message(), { timeoutMs: 50 });
    expect(r.result).toEqual({ kind: "network_error", error: "timeout" });
  });
});

describe("the key", () => {
  test("Idempotency-Key and clientReference carry the same delivery key", async () => {
    const { client, seen, provider } = setup();
    const k = key(7);
    await client.send(k, message(), TIMEOUT);
    const req = seen[0];
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe(`${BASE}/v1/messages`);
    expect(req?.headers.get("idempotency-key")).toBe(k);
    expect(await req?.json()).toMatchObject({ clientReference: k });
    expect(provider.ledger.snapshot().attempts[0]).toMatchObject({
      idempotencyKey: k,
      clientReference: k,
    });
  });

  test("every send carries the expected mode", async () => {
    const { client, seen } = setup("unkeyed");
    await client.send(key(8), message(), TIMEOUT);
    expect(seen[0]?.headers.get(EXPECTED_MODE_HEADER)).toBe("unkeyed");
  });

  test("trace headers go along as HTTP headers and cannot replace the key or the mode", async () => {
    const { client, seen } = setup("keyed");
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const r = await client.send(key(9), message(), {
      ...TIMEOUT,
      headers: { traceparent, "idempotency-key": "x", [EXPECTED_MODE_HEADER]: "unkeyed" },
    });
    expect(r.result).toMatchObject({ kind: "response", status: 202 });
    expect(seen[0]?.headers.get("traceparent")).toBe(traceparent);
    expect(seen[0]?.headers.get("idempotency-key")).toBe(key(9));
    expect(seen[0]?.headers.get(EXPECTED_MODE_HEADER)).toBe("keyed");
  });

  test("a plain string is not a key", async () => {
    const { client } = setup();
    // @ts-expect-error send() takes only a DeliveryIdempotencyKey, never a plain string
    const r = await client.send("a".repeat(64), message(), TIMEOUT);
    expect(r.result.kind).toBe("response");
  });
});

describe("info: the provider's live channel and mode", () => {
  test("reads GET /v1/health, and follows a live mode change", async () => {
    const { client, provider, seen } = setup("keyed");
    expect(await client.info(TIMEOUT)).toEqual({ channel: "sms", mode: "keyed" });
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.url).toBe(`${BASE}/v1/health`);
    provider.ledger.control({ mode: "unkeyed" });
    expect(await client.info(TIMEOUT)).toEqual({ channel: "sms", mode: "unkeyed" });
  });

  test("throws ProviderUnavailableError when the answer is not a contract health body", async () => {
    const bodies = [
      () => Promise.resolve(new Response("<html>502</html>", { status: 502 })),
      () => Promise.resolve(Response.json({ status: "ok", channel: "sms" })),
      () =>
        Promise.resolve(
          Response.json({ status: "ok", channel: "sms", mode: "keyed" }, { status: 500 }),
        ),
      () => Promise.reject(new TypeError("fetch failed")),
      () => Promise.resolve(new Response(new ReadableStream({ start() {} }))),
    ];
    for (const res of bodies) {
      const client = createProviderClient({ baseUrl: BASE, expectedMode: "keyed", fetch: res });
      await expect(client.info({ timeoutMs: 50 })).rejects.toBeInstanceOf(ProviderUnavailableError);
    }
  });
});
