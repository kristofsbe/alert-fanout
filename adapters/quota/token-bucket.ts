// Provider rate limit shared by every channel worker: one Valkey hash per provider, updated by a
// Lua script (atomic on the server). The script is a line-by-line port of core/token-bucket.ts:
// integer micro-tokens, the same refill, rounding and clock-step rule, so both give identical
// answers (adapters/quota/token-bucket.int.test.ts checks this differentially).
//
// Time comes from the Valkey server (`TIME`, truncated to ms), so workers on different hosts
// share one clock. The optional 6th argument replaces it with an explicit nowMs (tests only).
import { createHash } from "node:crypto";
import { refillPerMs, type BucketConfig, type BucketState } from "../../core/token-bucket.ts";

// KEYS[1] = bucket hash {m: micro-tokens, u: updatedAtMs}
// ARGV = rate (micro-tokens per ms, already rounded), capacity, need, mode, nowMs
// Returns {granted 0|1, waitMs (-1 = never), microTokens', updatedAtMs'}.
export const TAKE_SCRIPT = `
local function ceilDiv(a, b)
  local q = math.floor(a / b)
  if q * b < a then return q + 1 end
  return q
end
local rate = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local need = tonumber(ARGV[3])
local now
if ARGV[4] == 'at' then
  now = tonumber(ARGV[5])
else
  local t = redis.call('TIME')
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local s = redis.call('HMGET', KEYS[1], 'm', 'u')
local micro, updated
if s[1] then
  micro = tonumber(s[1])
  updated = tonumber(s[2])
else
  micro = capacity
  updated = now
end
local base = math.min(micro, capacity)
local elapsed = math.max(0, now - updated)
local tokens
if elapsed >= ceilDiv(capacity - base, rate) then
  tokens = capacity
else
  tokens = base + elapsed * rate
end
updated = math.max(updated, now)
local granted = 0
local waitMs = 0
if tokens >= need then
  granted = 1
  tokens = tokens - need
elseif need > capacity then
  waitMs = -1
else
  waitMs = ceilDiv(need - tokens, rate)
end
redis.call('HSET', KEYS[1], 'm', string.format('%d', tokens), 'u', string.format('%d', updated))
return {granted, waitMs, tokens, updated}
`;

const TAKE_SHA = createHash("sha1").update(TAKE_SCRIPT).digest("hex");
const MICRO = 1_000_000;

/** The subset of a node-redis client this adapter uses. */
export type ValkeyCommands = {
  sendCommand(args: string[]): Promise<unknown>;
};

export type QuotaTake = {
  readonly granted: boolean;
  /** 0 when granted; otherwise ms until `cost` tokens are there (Infinity if cost > burst). */
  readonly waitMs: number;
};

export type Quota<P extends string> = {
  /** Takes `cost` tokens from the provider's bucket if they are there, on the server clock. */
  take(provider: P, cost?: number): Promise<QuotaTake>;
  /** Test only: the same script with an explicit clock; also returns the stored state. */
  takeAt(
    provider: P,
    cost: number,
    nowMs: number,
  ): Promise<QuotaTake & { readonly state: BucketState }>;
};

export type QuotaOptions<P extends string> = {
  buckets: Readonly<Record<P, BucketConfig>>;
  /** Key prefix, default `quota:`; the key is `${prefix}${provider}`. */
  prefix?: string;
};

function isNoScript(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("NOSCRIPT");
}

function asReply(raw: unknown): [number, number, number, number] {
  if (!Array.isArray(raw) || raw.length !== 4 || !raw.every((v) => typeof v === "number")) {
    throw new Error(`unexpected token bucket reply: ${JSON.stringify(raw)}`);
  }
  return raw as [number, number, number, number];
}

export function createQuota<P extends string>(
  client: ValkeyCommands,
  opts: QuotaOptions<P>,
): Quota<P> {
  const prefix = opts.prefix ?? "quota:";

  async function run(provider: P, cost: number, nowMs: number | null) {
    const config = opts.buckets[provider];
    if (!Number.isSafeInteger(cost) || cost < 0) throw new Error(`cost must be an integer >= 0`);
    const args = [
      "1",
      `${prefix}${provider}`,
      String(refillPerMs(config)),
      String(config.burst * MICRO),
      String(cost * MICRO),
      nowMs === null ? "server" : "at",
      nowMs === null ? "0" : String(nowMs),
    ];
    let raw: unknown;
    try {
      raw = await client.sendCommand(["EVALSHA", TAKE_SHA, ...args]);
    } catch (e) {
      if (!isNoScript(e)) throw e;
      raw = await client.sendCommand(["EVAL", TAKE_SCRIPT, ...args]);
    }
    const [granted, wait, microTokens, updatedAtMs] = asReply(raw);
    return {
      granted: granted === 1,
      waitMs: wait < 0 ? Number.POSITIVE_INFINITY : wait,
      state: { microTokens, updatedAtMs },
    };
  }

  return {
    async take(provider, cost = 1) {
      const { granted, waitMs } = await run(provider, cost, null);
      return { granted, waitMs };
    },
    takeAt(provider, cost, nowMs) {
      if (!Number.isSafeInteger(nowMs)) throw new Error("nowMs must be an integer");
      return run(provider, cost, nowMs);
    },
  };
}
