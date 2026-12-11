// Handler failures: transient (a dependency is unreachable or briefly refusing work; the same
// message succeeds once it is back) or permanent (anything else). The broker consumer backs off
// transient failures instead of spending the queue's delivery limit on them.
//
// Classification is deliberately narrow: only errors that name a connection, timeout or restart
// are transient. An unknown error is permanent and keeps the delivery-limit behaviour, so a poison
// message is still dead-lettered.
import { backoffMs, type BackoffConfig } from "./backoff.ts";

export type FailureClass = "transient" | "permanent";

/** Node socket and DNS errors. */
const SOCKET_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EAI_AGAIN",
]);

/** postgres.js connection errors. */
const PG_CLIENT_CODES = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "CONNECT_TIMEOUT",
]);

/**
 * Postgres SQLSTATEs: class 08 (connection exception) and these. 57P01-57P03: the server is
 * shutting down, crashed or still starting; 53300: too many connections; 40001 and 40P01: the
 * transaction lost a serialization or deadlock check and is safe to run again.
 */
const PG_SQLSTATES = new Set(["57P01", "57P02", "57P03", "53300", "40001", "40P01"]);

/** Error names from the Valkey client (node-redis) and from AbortSignal.timeout(). */
const TRANSIENT_NAMES = new Set([
  "SocketClosedUnexpectedlyError",
  "ConnectionTimeoutError",
  "ClientOfflineError",
  "SocketTimeoutError",
  "DisconnectsClientError",
  "ReconnectStrategyError",
  "TimeoutError",
]);

const MAX_DEPTH = 8;

function classifyAt(e: unknown, depth: number): FailureClass {
  if (depth > MAX_DEPTH || typeof e !== "object" || e === null) return "permanent";
  // Several errors at once (a batch with failed deliveries): transient only if all are.
  if (e instanceof AggregateError) {
    const errors: unknown[] = e.errors;
    return errors.length > 0 && errors.every((x) => classifyAt(x, depth + 1) === "transient")
      ? "transient"
      : "permanent";
  }
  const { code, name, cause } = e as { code?: unknown; name?: unknown; cause?: unknown };
  if (typeof code === "string") {
    if (SOCKET_CODES.has(code) || PG_CLIENT_CODES.has(code)) return "transient";
    if (/^08[0-9A-Z]{3}$/.test(code) || PG_SQLSTATES.has(code)) return "transient";
  }
  if (typeof name === "string" && TRANSIENT_NAMES.has(name)) return "transient";
  // node-redis error subclasses inherit Error.prototype.name ("Error") without overriding `.name`.
  const ctorName = (e as { constructor?: { name?: unknown } }).constructor?.name;
  if (typeof ctorName === "string" && TRANSIENT_NAMES.has(ctorName)) return "transient";
  return cause === undefined ? "permanent" : classifyAt(cause, depth + 1);
}

export function classifyFailure(e: unknown): FailureClass {
  return classifyAt(e, 0);
}

export type TransientPolicy = BackoffConfig & {
  /**
   * How long one delivery of a message may be held (un-acked) while its transient failures are
   * retried in-process. Must stay well under the broker's consumer timeout (RabbitMQ: 30 min).
   */
  readonly maxHoldMs: number;
};

export const DEFAULT_TRANSIENT_POLICY: TransientPolicy = {
  baseMs: 250,
  capMs: 15_000,
  maxHoldMs: 5 * 60_000,
};

export type TransientStep =
  /** Wait `ms`, then run the handler again on the same delivery. */
  | { readonly kind: "retry"; readonly ms: number }
  /** The hold budget is spent: return the message without spending a delivery. */
  | { readonly kind: "release" };

/**
 * After the `failures`-th transient failure (1-based) of one delivery that has been held for
 * `heldMs`: retry after a capped exponential backoff while the wait still fits the hold budget,
 * otherwise release the message.
 */
export function transientStep(
  failures: number,
  heldMs: number,
  policy: TransientPolicy,
  rng: () => number,
): TransientStep {
  const ms = backoffMs(failures, policy, rng);
  return heldMs + ms > policy.maxHoldMs ? { kind: "release" } : { kind: "retry", ms };
}
