// Channel worker entry point: `CHANNEL=sms node app/worker/main.ts` (design.md flow 4).
// Env: CHANNEL (sms|email|push; or ROLE=worker-<channel>), FAKE_<CHANNEL>_URL (or PROVIDER_URL),
// PG* (or DATABASE_URL), RABBITMQ_* (or AMQP_URL), VALKEY_URL,
// QUOTA_RATE_PER_SECOND, QUOTA_BURST (the provider's shared bucket), WORKER_PREFETCH (batches in
// flight), WORKER_CONCURRENCY (deliveries in flight), LEASE_MS, SEND_TIMEOUT_MS,
// LEASE_MARGIN_MS, BACKOFF_BASE_MS, BACKOFF_CAP_MS, MAX_RETRY_AFTER_MS,
// PROVIDER_MODE (keyed|unkeyed, required: the mode of the provider at FAKE_<CHANNEL>_URL; the
// worker refuses to start if the provider's live channel or mode (GET /v1/health) or
// channel_settings disagrees, never sends an alert that froze another mode, and stops with exit 1
// if the provider refuses a send with 412 mode_mismatch), PROVIDER_CHECK_WAIT_MS (how long the
// startup check waits for an unreachable provider), FAILPOINT=after_provider_accept, FAILPOINT_AT,
// RECORD_DELAY_MS (proof only), OTEL_SPANS_FILE (optional: a span per batch and per provider send
// in the alert's trace, continued from the message headers).
import { z } from "zod";
import { consumeBatches } from "../../adapters/broker/consumer.ts";
import { DEFAULT_DELIVERY_LIMIT } from "../../adapters/broker/topology.ts";
import { createProviderClient } from "../../adapters/provider/client.ts";
import { createQuota } from "../../adapters/quota/token-bucket.ts";
import type { Channel } from "../../contracts/alerts.ts";
import { ProviderMode } from "../../contracts/fake-provider.ts";
import { channelSettingsMode } from "../../adapters/db/repo.ts";
import {
  amqpUrl,
  databaseUrl,
  Failpoint,
  intVar,
  parseEnv,
  providerUrl,
  valkeyUrl,
  workerChannel,
} from "../config.ts";
import {
  createLimiter,
  createLog,
  errorFields,
  failpoint,
  openBroker,
  openDb,
  openValkey,
  processId,
  runMain,
  untilAborted,
} from "../runtime.ts";
import { startTracing, traceHeadersOf } from "../telemetry.ts";
import { assertModeMatches, createBatchHandler } from "./batch.ts";
import { checkProvider } from "./provider-check.ts";

const channel = (() => {
  try {
    return workerChannel();
  } catch {
    return undefined;
  }
})();
const role = channel ? `worker-${channel}` : "worker";
const log = createLog(role);

runMain(log, async (s) => {
  const ch: Channel = channel ?? workerChannel(); // throws ConfigError with the variable name
  startTracing(role);
  const env = parseEnv(
    z.object({
      QUOTA_RATE_PER_SECOND: z.coerce.number().positive().default(100),
      QUOTA_BURST: intVar(20),
      WORKER_PREFETCH: intVar(2),
      WORKER_CONCURRENCY: intVar(16),
      LEASE_MS: intVar(60_000),
      SEND_TIMEOUT_MS: intVar(2_000),
      LEASE_MARGIN_MS: intVar(1_000),
      BACKOFF_BASE_MS: intVar(50),
      BACKOFF_CAP_MS: intVar(2_000),
      MAX_RETRY_AFTER_MS: intVar(5_000),
      PROVIDER_MODE: ProviderMode,
      PROVIDER_CHECK_WAIT_MS: intVar(30_000, 0),
      RECORD_DELAY_MS: intVar(0, 0),
    }),
  );
  if (env.LEASE_MS < env.SEND_TIMEOUT_MS + env.LEASE_MARGIN_MS) {
    throw new Error("LEASE_MS must be at least SEND_TIMEOUT_MS + LEASE_MARGIN_MS");
  }
  const afterAccept = failpoint("after_provider_accept", parseEnv(Failpoint), log);
  const provider = createProviderClient({
    baseUrl: providerUrl(ch),
    expectedMode: env.PROVIDER_MODE,
  });
  // The provider's live channel and mode, then channel_settings: all three must agree.
  const live = await checkProvider(provider, {
    channel: ch,
    mode: env.PROVIDER_MODE,
    waitMs: env.PROVIDER_CHECK_WAIT_MS,
    timeoutMs: env.SEND_TIMEOUT_MS,
    signal: s.signal,
    log,
  });
  const sql = openDb(s, databaseUrl(), role, env.WORKER_CONCURRENCY + 2);
  assertModeMatches(ch, await channelSettingsMode(sql, ch), env.PROVIDER_MODE);
  const valkey = await openValkey(s, valkeyUrl(), log);
  const conn = await openBroker(s, amqpUrl(), log);
  const quota = createQuota<Channel>(valkey, {
    buckets: {
      sms: { ratePerSecond: env.QUOTA_RATE_PER_SECOND, burst: env.QUOTA_BURST },
      email: { ratePerSecond: env.QUOTA_RATE_PER_SECOND, burst: env.QUOTA_BURST },
      push: { ratePerSecond: env.QUOTA_RATE_PER_SECOND, burst: env.QUOTA_BURST },
    },
  });
  const workerId = processId(role);

  // Stops on shutdown or when the provider refuses a send for this mode (then exits non-zero).
  const stop = new AbortController();
  s.signal.addEventListener("abort", () => stop.abort(), { once: true });
  let fatal: Error | undefined;
  const handler = createBatchHandler({
    sql,
    channel: ch,
    providerMode: env.PROVIDER_MODE,
    workerId,
    quota,
    provider,
    onFatal: (e) => {
      if (fatal !== undefined) return;
      fatal = e;
      log("stopping: provider mode mismatch", errorFields(e));
      stop.abort();
    },
    leaseMs: env.LEASE_MS,
    sendTimeoutMs: env.SEND_TIMEOUT_MS,
    leaseMarginMs: env.LEASE_MARGIN_MS,
    backoff: { baseMs: env.BACKOFF_BASE_MS, capMs: env.BACKOFF_CAP_MS },
    maxRetryAfterMs: env.MAX_RETRY_AFTER_MS,
    limit: createLimiter(env.WORKER_CONCURRENCY),
    afterAccept,
    recordDelayMs: env.RECORD_DELAY_MS,
    signal: stop.signal,
    rng: Math.random,
    log,
  });

  const consumer = consumeBatches(conn, ch, {
    prefetch: env.WORKER_PREFETCH,
    deliveryLimit: DEFAULT_DELIVERY_LIMIT,
    handler: ({ body, headers }) => handler(body, traceHeadersOf(headers)),
    onError: (e, verdict) => log("batch handler error", { verdict, ...errorFields(e) }),
  });
  log("worker started", {
    workerId,
    channel: ch,
    providerMode: env.PROVIDER_MODE,
    liveProvider: live,
    prefetch: env.WORKER_PREFETCH,
    concurrency: env.WORKER_CONCURRENCY,
  });

  await untilAborted(stop.signal);
  // Stop taking batches and let the ones in flight settle (each send has its timeout).
  await consumer.close();
  if (fatal !== undefined) throw fatal;
});
