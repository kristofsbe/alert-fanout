// The worker's startup check against the in-process fake provider: it refuses to start unless the
// provider's live channel and mode are the worker's.
import { describe, expect, test } from "vite-plus/test";
import type { Channel } from "../../contracts/alerts.ts";
import type { ProviderMode } from "../../contracts/fake-provider.ts";
import { createFakeProvider } from "../fake-provider/app.ts";
import { createProviderClient, type Fetch } from "../../adapters/provider/client.ts";
import { ModeMismatchError } from "./batch.ts";
import { checkProvider } from "./provider-check.ts";

const BASE = "http://provider.test";

function client(channel: Channel, mode: ProviderMode, expectedMode: ProviderMode) {
  const provider = createFakeProvider({ channel, mode, seed: 1 });
  const fetch: Fetch = async (url, init) => provider.app.request(url, init);
  return { provider, client: createProviderClient({ baseUrl: BASE, expectedMode, fetch }) };
}

const check = (channel: Channel, mode: ProviderMode, waitMs = 0) => ({
  channel,
  mode,
  waitMs,
  timeoutMs: 200,
  retryMs: 5,
  signal: new AbortController().signal,
  log: () => {},
});

describe("checkProvider", () => {
  test("passes when channel and mode match", async () => {
    const { client: c } = client("sms", "keyed", "keyed");
    expect(await checkProvider(c, check("sms", "keyed"))).toEqual({
      channel: "sms",
      mode: "keyed",
    });
  });

  test("keyed worker, unkeyed provider: refuses, and nothing is sent", async () => {
    const { client: c, provider } = client("sms", "unkeyed", "keyed");
    await expect(checkProvider(c, check("sms", "keyed"))).rejects.toThrow(ModeMismatchError);
    await expect(checkProvider(c, check("sms", "keyed"))).rejects.toThrow(
      "provider is sms unkeyed, worker is sms with PROVIDER_MODE keyed",
    );
    expect(provider.ledger.snapshot().attempts).toEqual([]);
  });

  test("unkeyed worker, keyed provider: refuses", async () => {
    const { client: c } = client("email", "keyed", "unkeyed");
    await expect(checkProvider(c, check("email", "unkeyed"))).rejects.toThrow(ModeMismatchError);
  });

  test("provider of another channel: refuses", async () => {
    const { client: c } = client("email", "keyed", "keyed");
    await expect(checkProvider(c, check("sms", "keyed"))).rejects.toThrow(
      "provider is email keyed, worker is sms",
    );
  });

  test("a mismatch is not retried, even with time left", async () => {
    let calls = 0;
    const provider = createFakeProvider({ channel: "sms", mode: "unkeyed", seed: 1 });
    const c = createProviderClient({
      baseUrl: BASE,
      expectedMode: "keyed",
      fetch: async (url, init) => {
        calls += 1;
        return provider.app.request(url, init);
      },
    });
    await expect(checkProvider(c, check("sms", "keyed", 10_000))).rejects.toThrow(
      ModeMismatchError,
    );
    expect(calls).toBe(1);
  });

  test("waits for a provider that is not up yet, then checks it", async () => {
    let calls = 0;
    const provider = createFakeProvider({ channel: "sms", mode: "unkeyed", seed: 1 });
    const c = createProviderClient({
      baseUrl: BASE,
      expectedMode: "keyed",
      fetch: async (url, init) => {
        calls += 1;
        if (calls < 3) throw new TypeError("fetch failed");
        return provider.app.request(url, init);
      },
    });
    await expect(checkProvider(c, check("sms", "keyed", 10_000))).rejects.toThrow(
      ModeMismatchError,
    );
    expect(calls).toBe(3);
  });

  test("an unreachable provider fails the check once the wait is over", async () => {
    const c = createProviderClient({
      baseUrl: BASE,
      expectedMode: "keyed",
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await expect(checkProvider(c, check("sms", "keyed", 20))).rejects.toThrow("GET /v1/health");
  });
});
