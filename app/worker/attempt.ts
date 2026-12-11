// What a channel worker asks record_attempt for, given the class of the provider's answer
// (docs/design.md, attempt table). The database applies the mode, the attempt limit, the
// `uncertain` flag and an existing outcome on top of this request (it may coerce it).
import type { ProviderClass, ProviderResult } from "../../core/provider-result.ts";

export type AttemptWrite = {
  toState: "accepted" | "queued" | "failed" | "unknown";
  ambiguous: boolean;
  providerMessageId?: string;
};

export function attemptWrite(cls: ProviderClass, providerMessageId: string | null): AttemptWrite {
  switch (cls) {
    case "accepted":
      if (providerMessageId === null) throw new Error("an acceptance needs a providerMessageId");
      return { toState: "accepted", ambiguous: false, providerMessageId };
    case "definite_reject":
      // 400 invalid_request: the same request can never succeed.
      return { toState: "failed", ambiguous: false };
    case "mode_mismatch":
      // 412: not accepted, the provider's mode is not the worker's. The worker stops after this.
      return { toState: "queued", ambiguous: false };
    case "retryable":
      // 429 / 503: not accepted. queued(n + 1), or failed/unknown past the attempt limit.
      return { toState: "queued", ambiguous: false };
    case "ambiguous":
      // 500, timeout, reset, unknown pair: keyed retries with the same key; unkeyed is coerced to
      // unknown by the database (never resent).
      return { toState: "queued", ambiguous: true };
    case "key_conflict":
      // 409: the key already has an acceptance; never retried.
      return { toState: "unknown", ambiguous: true };
  }
}

/** Short description of the provider's answer for attempt_log (no recipient data). */
export function describeResult(result: ProviderResult): string {
  if (result.kind === "network_error") return result.error;
  const body = result.body.kind === "error" ? ` ${result.body.error}` : "";
  return `${result.status}${body}`;
}
