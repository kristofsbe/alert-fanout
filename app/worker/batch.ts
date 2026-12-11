// One batch message, as design.md flow 4 describes it: claim the batch's queued deliveries with a
// lease, send each (quota token first), record every result, retry retryable results in-process
// while attempts remain. The handler resolves (message acked) only when every delivery it claimed
// has a durable state other than `sending` and none is left `queued`; otherwise it throws and the
// message comes back. Deliveries another worker holds are left to it or to the reaper.
import type { Channel } from "../../contracts/alerts.ts";
import type { BatchMessage } from "../../adapters/broker/messages.ts";
import type { Queryable } from "../../adapters/db/client.ts";
import {
  claimBatchDeliveries,
  claimDelivery,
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
import { attemptWrite, describeResult, type AttemptWrite } from "./attempt.ts";

export type WorkerDeps = {
  sql: Queryable;
  channel: Channel;
  workerId: string;
  quota: Quota<Channel>;
  provider: ProviderClient;
  /** Lease per claim. Must cover the claimed deliveries at the provider quota. */
  leaseMs: number;
  sendTimeoutMs: number;
  /** A send starts only with at least sendTimeoutMs + this much lease left. */
  leaseMarginMs: number;
  backoff: BackoffConfig;
  /** Upper bound for honouring a 429's Retry-After. */
  maxRetryAfterMs: number;
  /** Bounds the deliveries in flight across all batches of this process. */
  limit: <T>(task: () => Promise<T>) => Promise<T>;
  /** Failpoint after_provider_accept: runs after a 2xx acceptance, before record_attempt. */
  afterAccept: () => void;
  /** Aborted on shutdown: no new retries start; a delivery left queued requeues the message. */
  signal: AbortSignal;
  rng: () => number;
  log: Log;
};

/** Final state of one delivery as far as this worker is concerned. */
type Settled = { state: AttemptState; attempts: number; mine: boolean };

export function createBatchHandler(d: WorkerDeps): (msg: BatchMessage) => Promise<void> {
  return async (msg) => {
    if (msg.channel !== d.channel) throw new Error(`batch ${msg.batchId} is for ${msg.channel}`);
    const leaseUntil = Date.now() + d.leaseMs;
    const claimed = await claimBatchDeliveries(d.sql, {
      batchId: msg.batchId,
      leaseUntil: new Date(leaseUntil),
      worker: d.workerId,
    });
    if (claimed.length === 0) {
      d.log("batch has nothing to claim", { batchId: msg.batchId });
      return;
    }
    const results = await Promise.allSettled(
      claimed.map((c) => d.limit(() => deliver(d, c, leaseUntil))),
    );
    const byState: Record<string, number> = {};
    let errors = 0;
    let attempts = 0;
    for (const r of results) {
      if (r.status === "rejected") {
        errors += 1;
        d.log("delivery error", { batchId: msg.batchId, error: String(r.reason) });
        continue;
      }
      attempts += r.value.attempts;
      const k = r.value.mine ? r.value.state : `lost:${r.value.state}`;
      byState[k] = (byState[k] ?? 0) + 1;
    }
    d.log("batch done", {
      batchId: msg.batchId,
      claimed: claimed.length,
      attempts,
      byState,
      errors,
    });
    const leftQueued = results.some(
      (r) => r.status === "fulfilled" && r.value.mine && r.value.state === "queued",
    );
    if (errors > 0 || leftQueued) {
      // Not every claimed delivery is settled: the broker redelivers the batch; queued ones are
      // claimed again, sending ones wait for their lease to expire.
      throw new Error(`batch ${msg.batchId} not settled (errors ${errors}, queued ${leftQueued})`);
    }
  };
}

async function waitForToken(d: WorkerDeps, leaseUntil: number): Promise<boolean> {
  for (;;) {
    const t = await d.quota.take(d.channel);
    if (t.granted) return true;
    if (!Number.isFinite(t.waitMs)) throw new Error("quota burst is smaller than one token");
    if (Date.now() + t.waitMs > leaseUntil - d.sendTimeoutMs - d.leaseMarginMs) return false;
    await sleep(Math.min(t.waitMs, 1000));
  }
}

async function deliver(d: WorkerDeps, c: ClaimedDelivery, claimLease: number): Promise<Settled> {
  const key = parseDeliveryKey(c.deliveryKey);
  if (!key.ok) throw new Error(`delivery ${c.deliveryId} has a malformed key`);
  const message = { channel: c.channel, to: c.recipient, title: c.title, body: c.body };
  let attemptNo = c.attemptNo;
  let leaseUntil = claimLease;
  let attempts = 0;

  for (;;) {
    let write: AttemptWrite;
    let detail: string;
    let retryAfterMs = 0;
    const canSend = await waitForToken(d, leaseUntil);
    if (!canSend || leaseUntil - Date.now() < d.sendTimeoutMs + d.leaseMarginMs) {
      // Not sent: a definite non-acceptance. queued(n + 1), then claimed again with a new lease.
      write = { toState: "queued", ambiguous: false };
      detail = "not sent: lease too short";
    } else {
      attempts += 1;
      const sent = await d.provider.send(key.value, message, { timeoutMs: d.sendTimeoutMs });
      const cls = classifyProviderResult(sent.result);
      if (cls === "accepted") d.afterAccept();
      write = attemptWrite(cls, sent.providerMessageId);
      detail = describeResult(sent.result);
      if (sent.retryAfterSeconds !== null) {
        retryAfterMs = Math.min(sent.retryAfterSeconds * 1000, d.maxRetryAfterMs);
      }
    }

    const r = await recordAttempt(d.sql, {
      deliveryId: c.deliveryId,
      attemptNo,
      toState: write.toState,
      ambiguous: write.ambiguous,
      ...(write.providerMessageId === undefined
        ? {}
        : { providerMessageId: write.providerMessageId }),
      worker: d.workerId,
      detail,
    });
    if (!r.applied) {
      // Stale: the lease expired and the reaper (or a receipt) moved the delivery on.
      d.log("attempt write rejected", {
        deliveryId: c.deliveryId,
        attemptNo,
        reason: r.reason,
        state: r.state,
        detail,
      });
      return { state: r.state, attempts, mine: false };
    }
    if (r.reason !== null && r.reason !== "attempts_exhausted") {
      d.log("attempt coerced", {
        deliveryId: c.deliveryId,
        attemptNo,
        reason: r.reason,
        state: r.state,
        detail,
      });
    }
    if (r.state !== "queued") return { state: r.state, attempts, mine: true };

    // Retry in-process with the same key.
    if (d.signal.aborted) return { state: "queued", attempts, mine: true };
    await sleep(Math.max(backoffMs(r.attemptNo - 1, d.backoff, d.rng), retryAfterMs), d.signal);
    if (d.signal.aborted) return { state: "queued", attempts, mine: true };
    leaseUntil = Date.now() + d.leaseMs;
    const claim = await claimDelivery(d.sql, {
      deliveryId: c.deliveryId,
      leaseUntil: new Date(leaseUntil),
      worker: d.workerId,
    });
    if (!claim.applied) return { state: claim.state, attempts, mine: false };
    attemptNo = claim.attemptNo;
  }
}
