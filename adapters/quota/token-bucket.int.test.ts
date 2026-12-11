// The Valkey token bucket against core/token-bucket.ts (differential, explicit clock), and the
// shared limit under concurrent clients on the server clock.
import fc from "fast-check";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { fcParams } from "../../core/testing/fc.ts";
import {
  MICRO,
  fullBucket,
  refillPerMs,
  takeTokens,
  type BucketConfig,
  type BucketState,
} from "../../core/token-bucket.ts";
import { startValkey, type TestValkey } from "./testing.ts";
import { createQuota } from "./token-bucket.ts";

let valkey: TestValkey;
const clients: { close(): Promise<void> }[] = [];

async function connect() {
  const c = createClient({ url: valkey.url });
  c.on("error", () => {}); // surfaced through the rejected command instead
  await c.connect();
  clients.push(c);
  return c;
}

async function serverMs(c: Awaited<ReturnType<typeof connect>>): Promise<number> {
  const [s, us] = await c.sendCommand<[string, string]>(["TIME"]);
  return Number(s) * 1000 + Math.floor(Number(us) / 1000);
}

beforeAll(async () => {
  valkey = await startValkey();
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await valkey?.stop();
});

describe("Valkey token bucket", () => {
  test("matches core/token-bucket.ts step by step for seeded (time step, cost) sequences", async () => {
    const client = await connect();
    let run = 0;
    const config = fc.record({
      ratePerSecond: fc.oneof(
        fc.double({ min: 0.0001, max: 100_000, noNaN: true }),
        fc.integer({ min: 1, max: 50 }),
      ),
      burst: fc.integer({ min: 1, max: 1_000_000 }),
    });
    const step = fc.record({
      // Mostly small forward steps; some clock steps back and some very long gaps.
      dtMs: fc.oneof(
        { weight: 6, arbitrary: fc.integer({ min: 0, max: 2_000 }) },
        { weight: 1, arbitrary: fc.integer({ min: -5_000, max: -1 }) },
        { weight: 1, arbitrary: fc.integer({ min: 0, max: 10 ** 12 }) },
      ),
      cost: fc.oneof(
        { weight: 6, arbitrary: fc.integer({ min: 0, max: 3 }) },
        { weight: 1, arbitrary: fc.integer({ min: 0, max: 2_000_000 }) },
      ),
    });
    await fc.assert(
      fc.asyncProperty(
        config,
        fc.integer({ min: 0, max: 2 ** 41 }),
        fc.array(step, { minLength: 1, maxLength: 40 }),
        async (cfg: BucketConfig, t0, steps) => {
          const quota = createQuota(client, { buckets: { p: cfg }, prefix: `diff:${run++}:` });
          let now = t0;
          // A missing key is a full bucket as of the first take (as in the script).
          let state: BucketState | null = null;
          for (const { dtMs, cost } of steps) {
            now = Math.max(0, now + dtMs);
            const expected = takeTokens(state ?? fullBucket(cfg, now), cfg, now, cost);
            const got = await quota.takeAt("p", cost, now);
            expect(got).toEqual(expected);
            state = expected.state;
          }
        },
      ),
      fcParams(200),
    );
  });

  test("concurrent clients never get more than burst + rate x elapsed", async () => {
    const cfg: BucketConfig = { ratePerSecond: 40, burst: 5 };
    const workers = await Promise.all(Array.from({ length: 12 }, () => connect()));
    const clock = await connect();
    const start = await serverMs(clock);
    const until = Date.now() + 1_500;
    const granted = await Promise.all(
      workers.map(async (c) => {
        const quota = createQuota(c, { buckets: { sms: cfg }, prefix: "conc:" });
        let n = 0;
        while (Date.now() < until) if ((await quota.take("sms")).granted) n++;
        return n;
      }),
    );
    const end = await serverMs(clock);
    const total = granted.reduce((a, b) => a + b, 0);
    // In micro-tokens, as the script counts: capacity + elapsed x R.
    const bound = cfg.burst * MICRO + (end - start) * refillPerMs(cfg);
    expect(total * MICRO).toBeLessThanOrEqual(bound);
    // And the bucket did refill (the limit is not trivially met by granting nothing).
    expect(total).toBeGreaterThan(cfg.burst);
  });

  test("take reports the wait until the cost is there, and Infinity above the burst", async () => {
    const client = await connect();
    const quota = createQuota(client, {
      buckets: { push: { ratePerSecond: 1, burst: 2 } },
      prefix: "wait:",
    });
    expect(await quota.take("push", 2)).toEqual({ granted: true, waitMs: 0 });
    const denied = await quota.take("push", 1);
    expect(denied.granted).toBe(false);
    expect(denied.waitMs).toBeGreaterThan(900);
    expect(denied.waitMs).toBeLessThanOrEqual(1_000);
    expect(await quota.take("push", 3)).toMatchObject({
      granted: false,
      waitMs: Number.POSITIVE_INFINITY,
    });
  });
});
