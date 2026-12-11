// One batch message, as design.md flow 4 describes it: for each queued delivery of the batch, take
// a quota token, claim the delivery with a lease, send it, record the result; retry retryable
// results in-process while attempts remain. Claiming one delivery at a time (not the whole batch)
// means a crash leaves only the sends in flight in `sending`; the rest stay `queued` for the
// redelivered message. The handler resolves (message acked) only when no delivery it handled is
// left `queued`; otherwise it throws and the message comes back. Deliveries another worker holds
// are left to it or to the reaper.
//
// Mode safety: the worker calls one provider and is told its mode (PROVIDER_MODE); at startup it
// checks the provider's live channel and mode (provider-check.ts). A batch whose alert froze
// another mode for this channel is not touched: nothing is claimed or sent, the handler throws,
// and the message is requeued (a worker with the right mode may take it) until the delivery limit
// dead-letters it. Its deliveries stay `queued`, so progress shows them as not done. Every send
// names PROVIDER_MODE; if the provider's live mode changed since startup it answers 412
// mode_mismatch without accepting. The delivery goes back to queued(n + 1) (not sent) and the
// worker calls `onFatal`: a configuration error for the channel, so the process stops.
import type { Channel } from "../../contracts/alerts.ts";
import type { ProviderMode } from "../../contracts/fake-provider.ts";
import type { BatchMessage } from "../../adapters/broker/messages.ts";
import type { Queryable } from "../../adapters/db/client.ts";
import {
  alertChannelMode,
  claimDelivery,
  claimDeliveryForSend,
  queuedDeliveryIds,
  recordAttempt,
  type AttemptState,
  type ClaimedDelivery,
} from "../../adapters/db/repo.ts";
import type { ProviderClient } from "../../adapters/provider/client.ts";
import type { Quota } from "../../adapters/quota/token-bucket.ts";
import { backoffMs, type BackoffConfig } from "../../core/backoff.ts";
import { parseDeliveryKey } from "../../core/key.ts";
import { classifyProviderResult } from "../../core/provider-result.ts";
import type { Log } from "../runtime.ts";
import { sleep } from "../runtime.ts";
import { inSpan, startSpan, type TraceHeaders } from "../telemetry.ts";
import { attemptWrite, describeResult, type AttemptWrite } from "./attempt.ts";

export type WorkerDeps = {
  sql: Queryable;
  channel: Channel;
  /** Mode of the provider this worker calls; only alerts that froze this mode are sent. */
  providerMode: ProviderMode;
  workerId: string;
  quota: Quota<Channel>;
  provider: ProviderClient;
  /** Lease per claim of one delivery; must cover one send (sendTimeoutMs + leaseMarginMs). */
  leaseMs: number;
  sendTimeoutMs: number;
  /** A send starts only with at least sendTimeoutMs + this much lease left. */
  leaseMarginMs: number;
  backoff: BackoffConfig;
  /** Upper bound for honouring a 429's Retry-After. */
  maxRetryAfterMs: number;
  /** Bounds the deliveries in flight across all batches of this process. */
  limit: <T>(task: () => Promise<T>) => Promise<T>;
  /**
   * The provider refused a send for this worker's mode (412). Called once per refused send; the
   * caller stops the worker (abort `signal`, exit non-zero).
   */
  onFatal: (e: Error) => void;
  /** Failpoint after_provider_accept: runs after a 2xx acceptance, before record_attempt. */
  afterAccept: () => void;
  /** Proof scenarios only: wait this long between the provider's answer and record_attempt. */
  recordDelayMs?: number;
  /** Aborted on shutdown: no new sends start; a delivery left queued requeues the message. */
  signal: AbortSignal;
  rng: () => number;
  log: Log;
};

/**
 * Final state of one delivery as far as this worker is concerned. `mine`: this worker wrote it
 * (or left it queued). `not_claimed`: it was no longer queued when this worker came to it.
 */
type Settled = { state: AttemptState | "not_claimed"; attempts: number; mine: boolean };

export class ModeMismatchError extends Error {
  override readonly name = "ModeMismatchError";
}

/** Startup check: the channel's configured mode for new alerts must be the provider's mode. */
export function assertModeMatches(
  channel: Channel,
  configured: ProviderMode | undefined,
  providerMode: ProviderMode,
): void {
  if (configured !== providerMode) {
    throw new ModeMismatchError(
      `channel_settings mode for ${channel} is ${configured ?? "missing"}, PROVIDER_MODE is ${providerMode}`,
    );
  }
}

/** `trace`: the trace context from the message headers; each batch and send gets a span in it. */
export function createBatchHandler(
  d: WorkerDeps,
): (msg: BatchMessage, trace?: TraceHeaders) => Promise<void> {
  return (msg, trace) =>
    inSpan(
      "process batch",
      {
        kind: "consumer",
        parent: trace,
        attributes: {
          "alert.id": msg.alertId,
          "batch.id": msg.batchId,
          "batch.channel": msg.channel,
        },
      },
      (span) => handleBatch(d, msg, span.headers),
    );
}

async function handleBatch(d: WorkerDeps, msg: BatchMessage, trace: TraceHeaders): Promise<void> {
  if (msg.channel !== d.channel) throw new Error(`batch ${msg.batchId} is for ${msg.channel}`);
  const frozen = await alertChannelMode(d.sql, msg.alertId, d.channel);
  if (frozen !== d.providerMode) {
    d.log("mode mismatch: batch not sent", {
      batchId: msg.batchId,
      alertId: msg.alertId,
      alertMode: frozen ?? null,
      providerMode: d.providerMode,
    });
    throw new ModeMismatchError(
      `batch ${msg.batchId}: alert mode ${frozen ?? "missing"}, provider mode ${d.providerMode}`,
    );
  }
  const ids = await queuedDeliveryIds(d.sql, msg.batchId);
  if (ids.length === 0) {
    d.log("batch has nothing to claim", { batchId: msg.batchId });
    return;
  }
  const results = await Promise.allSettled(ids.map((id) => d.limit(() => deliver(d, id, trace))));
  const byState: Record<string, number> = {};
  const reasons: unknown[] = [];
  let attempts = 0;
  for (const r of results) {
    if (r.status === "rejected") {
      reasons.push(r.reason);
      d.log("delivery error", { batchId: msg.batchId, error: String(r.reason) });
      continue;
    }
    attempts += r.value.attempts;
    const k = r.value.mine ? r.value.state : `lost:${r.value.state}`;
    byState[k] = (byState[k] ?? 0) + 1;
  }
  const errors = reasons.length;
  d.log("batch done", { batchId: msg.batchId, queued: ids.length, attempts, byState, errors });
  const leftQueued = results.some(
    (r) => r.status === "fulfilled" && r.value.mine && r.value.state === "queued",
  );
  if (errors > 0 || leftQueued) {
    // Not every delivery is settled: the batch runs again (held and retried in-process if
    // every error is transient, else redelivered); queued ones are claimed again, sending ones
    // wait for their lease to expire. The delivery errors go along so the consumer can tell a
    // database outage from a bug.
    const message = `batch ${msg.batchId} not settled (errors ${errors}, queued ${leftQueued})`;
    throw leftQueued ? new Error(message) : new AggregateError(reasons, message);
  }
}

/** Waits for a quota token; false if shutdown started first. */
async function waitForToken(d: WorkerDeps): Promise<boolean> {
  for (;;) {
    if (d.signal.aborted) return false;
    const t = await d.quota.take(d.channel);
    if (t.granted) return true;
    if (!Number.isFinite(t.waitMs)) throw new Error("quota burst is smaller than one token");
    await sleep(Math.min(t.waitMs, 1000), d.signal);
  }
}

async function deliver(d: WorkerDeps, deliveryId: number, trace: TraceHeaders): Promise<Settled> {
  let c: ClaimedDelivery | undefined;
  let attemptNo = 0;
  let attempts = 0;

  for (;;) {
    // Token first, then the claim, so the lease starts when the send can start. On shutdown the
    // delivery is still queued (first pass, or queued(n + 1) after a retryable result).
    if (!(await waitForToken(d))) return { state: "queued", attempts, mine: true };
    const leaseUntil = Date.now() + d.leaseMs;
    if (c === undefined) {
      c = await claimDeliveryForSend(d.sql, {
        deliveryId,
        leaseUntil: new Date(leaseUntil),
        worker: d.workerId,
      });
      if (c === undefined) return { state: "not_claimed", attempts, mine: false };
      attemptNo = c.attemptNo;
    } else {
      const claim = await claimDelivery(d.sql, {
        deliveryId,
        leaseUntil: new Date(leaseUntil),
        worker: d.workerId,
      });
      if (!claim.applied) return { state: claim.state, attempts, mine: false };
      attemptNo = claim.attemptNo;
    }
    const key = parseDeliveryKey(c.deliveryKey);
    if (!key.ok) throw new Error(`delivery ${deliveryId} has a malformed key`);

    let write: AttemptWrite;
    let detail: string;
    let retryAfterMs = 0;
    let fatal: ModeMismatchError | undefined;
    const modeMismatch = c.mode !== d.providerMode;
    if (modeMismatch) {
      // The batch check makes this unreachable (the mode is frozen on the alert). Never send:
      // a definite non-send, queued(n + 1), and the message is requeued.
      write = { toState: "queued", ambiguous: false };
      detail = `not sent: delivery mode ${c.mode}, provider mode ${d.providerMode}`;
    } else if (leaseUntil - Date.now() < d.sendTimeoutMs + d.leaseMarginMs) {
      // Not sent: a definite non-acceptance. queued(n + 1), then claimed again with a new lease.
      write = { toState: "queued", ambiguous: false };
      detail = "not sent: lease too short";
    } else {
      attempts += 1;
      const message = { channel: c.channel, to: c.recipient, title: c.title, body: c.body };
      const span = startSpan("provider send", {
        kind: "client",
        parent: trace,
        attributes: { "delivery.id": deliveryId, "attempt.no": attemptNo },
      });
      const sent = await d.provider.send(key.value, message, {
        timeoutMs: d.sendTimeoutMs,
        headers: span.headers,
      });
      span.setAttributes(
        sent.result.kind === "response"
          ? { "http.response.status_code": sent.result.status }
          : { "error.type": sent.result.error },
      );
      span.end();
      const cls = classifyProviderResult(sent.result);
      if (cls === "accepted") d.afterAccept();
      if (cls === "mode_mismatch") {
        fatal = new ModeMismatchError(
          `provider refused a send for ${d.channel}: live mode ${sent.providerMode ?? "unknown"}, PROVIDER_MODE ${d.providerMode}`,
        );
      }
      write = attemptWrite(cls, sent.providerMessageId);
      detail = describeResult(sent.result);
      if (sent.retryAfterSeconds !== null) {
        retryAfterMs = Math.min(sent.retryAfterSeconds * 1000, d.maxRetryAfterMs);
      }
      if (d.recordDelayMs) await sleep(d.recordDelayMs);
    }

    const r = await recordAttempt(d.sql, {
      deliveryId,
      attemptNo,
      toState: write.toState,
      ambiguous: write.ambiguous,
      ...(write.providerMessageId === undefined
        ? {}
        : { providerMessageId: write.providerMessageId }),
      worker: d.workerId,
      detail,
    });
    if (fatal !== undefined) {
      d.log("provider mode mismatch: stopping", {
        deliveryId,
        attemptNo,
        applied: r.applied,
        state: r.state,
        detail,
      });
      d.onFatal(fatal);
      return { state: r.state, attempts, mine: r.applied };
    }
    if (!r.applied) {
      // Stale: the lease expired and the reaper (or a receipt) moved the delivery on.
      d.log("attempt write rejected", {
        deliveryId,
        attemptNo,
        reason: r.reason,
        state: r.state,
        detail,
      });
      return { state: r.state, attempts, mine: false };
    }
    if (r.reason !== null && r.reason !== "attempts_exhausted") {
      d.log("attempt coerced", { deliveryId, attemptNo, reason: r.reason, state: r.state, detail });
    }
    if (modeMismatch) {
      d.log("mode mismatch: delivery not sent", { deliveryId, attemptNo, state: r.state, detail });
      return { state: r.state, attempts, mine: true };
    }
    if (r.state !== "queued") return { state: r.state, attempts, mine: true };

    // Retry in-process with the same key.
    if (d.signal.aborted) return { state: "queued", attempts, mine: true };
    await sleep(Math.max(backoffMs(r.attemptNo - 1, d.backoff, d.rng), retryAfterMs), d.signal);
    if (d.signal.aborted) return { state: "queued", attempts, mine: true };
  }
}
