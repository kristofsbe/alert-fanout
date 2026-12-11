// Reference model of the delivery protocol for property tests: N deliveries of one channel, a
// fake provider (the oracle), channel workers that can crash at any point (including the
// `after_provider_accept` and before-ack failpoints), the lease reaper, and receipts that arrive
// late, twice or out of order. `runModel` is a pure function of (config, actions): the world is
// mutated locally only. One broker message carries one delivery (a batch of one).
import {
  compareAttempt,
  initialAttempt,
  nextAttempt,
  type AttemptContext,
  type AttemptEvent,
  type AttemptState,
  type ProviderMode,
} from "./attempt.ts";
import { deliveryKey, type DeliveryIdempotencyKey } from "./key.ts";
import {
  applyReceipt,
  initialOutcome,
  isTerminalOutcome,
  outcomeRank,
  type OutcomeState,
  type ReceiptInput,
} from "./outcome.ts";
import {
  classifyProviderResult,
  type ProviderClass,
  type ProviderErrorCode,
  type ProviderResult,
} from "./provider-result.ts";

export type ProviderBehaviour =
  | "accept"
  | "accept_then_500"
  | "accept_then_hang"
  | "fail_before_accept"
  | "rate_limited"
  | "invalid"
  | "lb_page"
  | "conflict_if_known";
export type Terminal = "delivered" | "failed" | null;

export type Action =
  /** Advance worker `w` one step: take a message (`pick`), claim, send, record, or ack. */
  | {
      readonly t: "worker";
      readonly w: number;
      readonly pick: number;
      readonly behaviour: ProviderBehaviour;
      readonly terminal: Terminal;
    }
  /** Worker `w` dies; its unacked message goes back to the queue. */
  | { readonly t: "crash"; readonly w: number }
  | { readonly t: "tick"; readonly ms: number }
  | { readonly t: "reap" }
  /** Deliver pending receipt `i` (any order: late and reordered receipts). */
  | { readonly t: "receipt"; readonly i: number }
  /** Emit receipt `i` again with the same receiptId (at-least-once delivery). */
  | { readonly t: "duplicate_receipt"; readonly i: number };

export type ModelConfig = {
  readonly mode: ProviderMode;
  readonly deliveries: number;
  readonly workers: number;
  readonly maxAttempts: number;
  readonly leaseMs: number;
  /**
   * Canaries only. resend_after_ambiguous: a worker records an ambiguous result as retryable, so
   * it resends. forget_uncertain: the store drops the `uncertain` flag before every attempt write.
   */
  readonly bug?: "resend_after_ambiguous" | "forget_uncertain";
};

/** States and events a run reached; a test checks the generators reach each of them. */
export type Coverage =
  | "crash_after_send"
  | "crash_after_accept"
  | "reaped_live_worker"
  | "stale_write_rejected"
  | "late_2xx_on_unknown"
  | "receipt_while_in_flight"
  | "unknown_resolved_by_receipt"
  | "accepted_by_outcome"
  | "key_conflict"
  | "failed_rejected"
  | "failed_attempts_exhausted"
  | "moved_to_unknown"
  | "stale_receipt"
  | "duplicate_receipt";

type Delivery = {
  readonly key: DeliveryIdempotencyKey;
  attempt: AttemptState;
  outcome: OutcomeState;
  /** Oracle: a send of this key got an ambiguous result, or its worker crashed after sending. */
  uncertainSend: boolean;
  resendsAfterUncertain: number;
  acceptedBy: "worker" | "receipt" | null;
};

type Message = { readonly delivery: number };

type Worker =
  | { readonly phase: "idle" }
  | { readonly phase: "holding" | "done"; readonly msg: Message }
  | { readonly phase: "claimed"; readonly msg: Message; readonly attemptNo: number }
  | {
      readonly phase: "responded";
      readonly msg: Message;
      readonly attemptNo: number;
      readonly cls: ProviderClass;
    };

type Acceptance = { readonly messageId: string; readonly key: string; readonly terminal: Terminal };
type ModelReceipt = ReceiptInput & { readonly clientReference: string };

type World = {
  readonly config: ModelConfig;
  nowMs: number;
  readonly deliveries: Delivery[];
  readonly byKey: Map<string, number>;
  readonly queue: Message[];
  readonly workers: Worker[];
  readonly acceptances: Acceptance[];
  readonly acceptancesByKey: Map<string, number>;
  readonly pending: ModelReceipt[];
  readonly emitted: ModelReceipt[];
  readonly violations: string[];
  readonly coverage: Set<Coverage>;
};

export type ModelRun = {
  readonly violations: readonly string[];
  readonly coverage: ReadonlySet<Coverage>;
  readonly acceptances: readonly Acceptance[];
  readonly deliveries: readonly Pick<Delivery, "key" | "attempt" | "outcome">[];
};

export function runModel(config: ModelConfig, actions: readonly Action[]): ModelRun {
  const world = createWorld(config);
  for (const action of actions) {
    step(world, action);
    checkAlways(world);
  }
  drain(world);
  checkAlways(world);
  checkQuiescent(world);
  return {
    violations: world.violations,
    coverage: world.coverage,
    acceptances: world.acceptances,
    deliveries: world.deliveries,
  };
}

function createWorld(config: ModelConfig): World {
  const deliveries = Array.from({ length: config.deliveries }, (_, i) => ({
    key: deliveryKey("00000000-0000-4000-8000-000000000001", `resident-${i}`, "sms"),
    attempt: initialAttempt,
    outcome: initialOutcome,
    uncertainSend: false,
    resendsAfterUncertain: 0,
    acceptedBy: null,
  }));
  return {
    config,
    nowMs: 0,
    deliveries,
    byKey: new Map(deliveries.map((d, i) => [d.key, i])),
    queue: deliveries.map((_, i) => ({ delivery: i })),
    workers: Array.from({ length: config.workers }, () => ({ phase: "idle" })),
    acceptances: [],
    acceptancesByKey: new Map(),
    pending: [],
    emitted: [],
    violations: [],
    coverage: new Set(),
  };
}

function step(world: World, action: Action): void {
  switch (action.t) {
    case "worker":
      return stepWorker(world, action);
    case "crash": {
      const i = action.w % world.workers.length;
      const worker = world.workers[i];
      if (worker === undefined || worker.phase === "idle") return;
      if (worker.phase === "responded") {
        delivery(world, worker.msg.delivery).uncertainSend = true;
        world.coverage.add(worker.cls === "accepted" ? "crash_after_accept" : "crash_after_send");
      }
      world.queue.push(worker.msg);
      world.workers[i] = { phase: "idle" };
      return;
    }
    case "tick":
      world.nowMs += action.ms;
      return;
    case "reap":
      return reap(world);
    case "receipt": {
      if (world.pending.length === 0) return;
      const [receipt] = world.pending.splice(action.i % world.pending.length, 1);
      if (receipt !== undefined) deliverReceipt(world, receipt);
      return;
    }
    case "duplicate_receipt": {
      const receipt = world.emitted[action.i % Math.max(1, world.emitted.length)];
      if (receipt !== undefined) world.pending.push(receipt);
      return;
    }
  }
}

function stepWorker(world: World, action: Extract<Action, { t: "worker" }>): void {
  const i = action.w % world.workers.length;
  const worker = world.workers[i];
  if (worker === undefined) return;
  const set = (next: Worker) => {
    world.workers[i] = next;
  };

  switch (worker.phase) {
    case "idle": {
      if (world.queue.length === 0) return;
      const [msg] = world.queue.splice(action.pick % world.queue.length, 1);
      if (msg !== undefined) set({ phase: "holding", msg });
      return;
    }
    case "holding": {
      const d = delivery(world, worker.msg.delivery);
      const n = d.attempt.attemptNo;
      const leaseUntilMs = world.nowMs + world.config.leaseMs;
      // Not queued: another worker holds it, or it is settled. Leave it and ack.
      if (write(world, d, { type: "claim", attemptNo: n, leaseUntilMs }) === null) {
        set({ phase: "done", msg: worker.msg });
        return;
      }
      set({ phase: "claimed", msg: worker.msg, attemptNo: n });
      return;
    }
    case "claimed": {
      const d = delivery(world, worker.msg.delivery);
      if (d.uncertainSend && world.config.mode === "unkeyed") d.resendsAfterUncertain += 1;
      const cls = classifyProviderResult(send(world, d.key, action.behaviour, action.terminal));
      if (cls === "ambiguous" || cls === "key_conflict") d.uncertainSend = true;
      if (cls === "key_conflict") world.coverage.add("key_conflict");
      set({ ...worker, phase: "responded", cls });
      return;
    }
    case "responded": {
      const d = delivery(world, worker.msg.delivery);
      const buggy = world.config.bug === "resend_after_ambiguous" && worker.cls === "ambiguous";
      const result = buggy ? "retryable" : worker.cls;
      const next = write(world, d, {
        type: "provider_result",
        attemptNo: worker.attemptNo,
        result,
      });
      // A recorded retry is finished by the same worker before it acks.
      set({ phase: next?.status === "queued" ? "holding" : "done", msg: worker.msg });
      return;
    }
    case "done":
      set({ phase: "idle" });
      return;
  }
}

/**
 * The fake provider. Keyed mode deduplicates on the key; 503/429/400 come before any acceptance.
 * `lb_page`: a proxy error page in front of the provider, nothing accepted. `conflict_if_known`:
 * stands in for a retry with another payload (409 in keyed mode once the key has an acceptance).
 */
function send(
  world: World,
  key: string,
  behaviour: ProviderBehaviour,
  terminal: Terminal,
): ProviderResult {
  const known = world.config.mode === "keyed" && (world.acceptancesByKey.get(key) ?? 0) > 0;
  const error = (status: number, code: ProviderErrorCode): ProviderResult => ({
    kind: "response",
    status,
    body: { kind: "error", error: code },
  });
  switch (behaviour) {
    case "fail_before_accept":
      return error(503, "unavailable");
    case "rate_limited":
      return error(429, "rate_limited");
    case "invalid":
      return error(400, "invalid_request");
    case "lb_page":
      return { kind: "response", status: 502, body: { kind: "unparseable" } };
    case "conflict_if_known":
      return known ? error(409, "key_conflict") : error(503, "unavailable");
    case "accept":
    case "accept_then_500":
    case "accept_then_hang":
      if (!known) accept(world, key, terminal);
      if (behaviour === "accept_then_500") return error(500, "internal");
      if (behaviour === "accept_then_hang") return { kind: "network_error", error: "timeout" };
      return {
        kind: "response",
        status: known ? 200 : 202,
        body: { kind: "accepted", replayed: known },
      };
  }
}

function accept(world: World, key: string, terminal: Terminal): void {
  const messageId = `m${world.acceptances.length + 1}`;
  world.acceptances.push({ messageId, key, terminal });
  world.acceptancesByKey.set(key, (world.acceptancesByKey.get(key) ?? 0) + 1);
  if (terminal === null) return; // `noReceipt`: no receipt will ever say.
  const receipts: ModelReceipt[] = [
    { receiptId: `${messageId}:1`, clientReference: key, status: "sent", sequence: 1 },
    { receiptId: `${messageId}:2`, clientReference: key, status: terminal, sequence: 2 },
  ];
  world.pending.push(...receipts);
  world.emitted.push(...receipts);
}

function reap(world: World): void {
  for (const [i, d] of world.deliveries.entries()) {
    if (d.attempt.status !== "sending" || world.nowMs < d.attempt.leaseUntilMs) continue;
    const n = d.attempt.attemptNo;
    const live = world.workers.some(
      (w) =>
        (w.phase === "claimed" || w.phase === "responded") &&
        w.msg.delivery === i &&
        w.attemptNo === n,
    );
    if (live) world.coverage.add("reaped_live_worker");
    const next = write(world, d, { type: "lease_expired", attemptNo: n });
    // Keyed mode: a new outbox batch for the requeued delivery.
    if (next?.status === "queued") world.queue.push({ delivery: i });
  }
}

function deliverReceipt(world: World, receipt: ModelReceipt): void {
  const index = world.byKey.get(receipt.clientReference);
  if (index === undefined) return;
  const d = delivery(world, index);
  if (d.attempt.status === "queued" || d.attempt.status === "sending") {
    world.coverage.add("receipt_while_in_flight");
  }
  const { result, state: next } = applyReceipt(d.outcome, receipt);
  if (result === "stale") world.coverage.add("stale_receipt");
  if (result === "duplicate") world.coverage.add("duplicate_receipt");
  if (outcomeRank(next.status) < outcomeRank(d.outcome.status)) {
    world.violations.push(`outcome moved back: ${d.outcome.status} -> ${next.status}`);
  }
  if (isTerminalOutcome(d.outcome.status) && next.status !== d.outcome.status) {
    world.violations.push(`terminal outcome changed: ${d.outcome.status} -> ${next.status}`);
  }
  d.outcome = next;
  write(world, d, { type: "receipt_correlated" });
}

/** Applies an attempt event; on success checks it moved forward and notes what accepted it. */
function write(world: World, d: Delivery, event: AttemptEvent): AttemptState | null {
  const ctx: AttemptContext = {
    mode: world.config.mode,
    maxAttempts: world.config.maxAttempts,
    nowMs: world.nowMs,
    hasOutcome: d.outcome.status !== null,
  };
  const from =
    world.config.bug === "forget_uncertain" && "uncertain" in d.attempt
      ? { ...d.attempt, uncertain: false }
      : d.attempt;
  const r = nextAttempt(from, event, ctx);
  if (!r.ok) {
    if (r.error.kind === "stale_attempt") world.coverage.add("stale_write_rejected");
    return null;
  }
  noteWrite(world, d.attempt, event, r.value);
  if (compareAttempt(r.value, d.attempt) <= 0) {
    world.violations.push(
      `attempt moved back: ${JSON.stringify(d.attempt)} -> ${JSON.stringify(r.value)}`,
    );
  }
  if (r.value.status === "accepted" && d.attempt.status !== "accepted") {
    const by2xx = event.type === "provider_result" && event.result === "accepted";
    d.acceptedBy = by2xx ? "worker" : "receipt";
  }
  d.attempt = r.value;
  return r.value;
}

function noteWrite(world: World, from: AttemptState, event: AttemptEvent, to: AttemptState): void {
  const by2xx = event.type === "provider_result" && event.result === "accepted";
  if (by2xx && from.status === "unknown") world.coverage.add("late_2xx_on_unknown");
  if (event.type === "receipt_correlated") world.coverage.add("unknown_resolved_by_receipt");
  else if (to.status === "accepted" && !by2xx) world.coverage.add("accepted_by_outcome");
  if (to.status === "failed") world.coverage.add(`failed_${to.reason}`);
  if (to.status === "unknown") world.coverage.add("moved_to_unknown");
}

/** Without crashes: workers finish, leases are reaped, queued work is sent, receipts arrive. */
function drain(world: World): void {
  const finish = (w: number): Action => ({
    t: "worker",
    w,
    pick: 0,
    behaviour: "accept",
    terminal: "delivered",
  });
  for (let guard = 0; ; guard++) {
    if (guard > 10_000) {
      world.violations.push("drain did not settle");
      return;
    }
    const busy = world.workers.findIndex((w) => w.phase !== "idle");
    if (busy >= 0) step(world, finish(busy));
    else if (world.queue.length > 0) step(world, finish(0));
    else if (world.deliveries.some((d) => d.attempt.status === "sending")) {
      step(world, { t: "tick", ms: world.config.leaseMs });
      step(world, { t: "reap" });
    } else break;
  }
  while (world.pending.length > 0) step(world, { t: "receipt", i: 0 });
}

/** Holds after every step. */
function checkAlways(world: World): void {
  for (const d of world.deliveries) {
    const accepted = world.acceptancesByKey.get(d.key) ?? 0;
    if (accepted > 1) world.violations.push(`${accepted} provider acceptances for one key`);
    if (d.resendsAfterUncertain > 0)
      world.violations.push("unkeyed: key resent after an uncertain send");
    if (d.attempt.status === "failed" && accepted > 0) {
      world.violations.push("attempt failed for a key the provider accepted");
    }
  }
}

/** Holds once every worker has finished and every receipt has been delivered. */
function checkQuiescent(world: World): void {
  for (const d of world.deliveries) {
    const { status } = d.attempt;
    if (status === "queued" || status === "sending") world.violations.push(`left ${status}`);
    const acceptances = world.acceptances.filter((a) => a.key === d.key);
    if (acceptances.length > 0 && status !== "accepted" && status !== "unknown") {
      world.violations.push(`provider accepted, attempt is ${status}`);
    }
    if (status === "unknown" && d.outcome.status !== null) {
      world.violations.push("unknown although a receipt arrived");
    }
    const [only] = acceptances;
    const expected = acceptances.length === 1 && only !== undefined ? only.terminal : null;
    if (acceptances.length <= 1 && d.outcome.status !== expected) {
      world.violations.push(`outcome ${d.outcome.status}, provider says ${expected}`);
    }
    if (world.config.mode === "unkeyed" && d.uncertainSend) {
      const resolved = status === "accepted" && d.acceptedBy === "receipt";
      if (status !== "unknown" && !resolved) {
        world.violations.push(`unkeyed uncertain send ended ${status} (by ${d.acceptedBy})`);
      }
    }
  }
}

function delivery(world: World, index: number): Delivery {
  const d = world.deliveries[index];
  if (d === undefined) throw new Error(`no delivery ${index}`);
  return d;
}
