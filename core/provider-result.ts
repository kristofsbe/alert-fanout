// Classifies what a channel worker saw from POST /v1/messages (docs/fake-provider-contract.md).
// The adapter parses the body with the contract schemas; core/ only sees the parsed shape.
// Only a 2xx with a SendMessageAccepted body proves acceptance. Only the exact error pairs below
// prove non-acceptance. Anything else is uncertain.

export type ProviderErrorCode =
  | "invalid_request"
  | "mode_mismatch"
  | "key_conflict"
  | "rate_limited"
  | "unavailable"
  | "internal";

export type ProviderBody =
  | { readonly kind: "accepted"; readonly replayed: boolean }
  | { readonly kind: "error"; readonly error: ProviderErrorCode }
  /** Not a contract body at all, e.g. a load balancer's error page. */
  | { readonly kind: "unparseable" };

export type ProviderResult =
  | { readonly kind: "response"; readonly status: number; readonly body: ProviderBody }
  | { readonly kind: "network_error"; readonly error: "timeout" | "reset" };

/**
 * accepted: the provider holds the message (202, or 200 replayed in keyed mode).
 * definite_reject: not accepted, and the same request cannot succeed (400 invalid_request).
 * mode_mismatch: not accepted; the sender's expected mode is not the provider's live mode (412).
 *   A configuration error for the whole channel, not a property of the delivery.
 * retryable: not accepted, a later retry may succeed (429 rate_limited, 503 unavailable).
 * key_conflict: 409, keyed mode: the key already has an acceptance. Uncertain, never retried.
 * ambiguous: may or may not be accepted (500, any other pair, unparseable body, timeout, reset).
 */
export type ProviderClass =
  | "accepted"
  | "definite_reject"
  | "mode_mismatch"
  | "retryable"
  | "key_conflict"
  | "ambiguous";

export function classifyProviderResult(result: ProviderResult): ProviderClass {
  if (result.kind === "network_error") return "ambiguous";
  const { status, body } = result;
  if (body.kind === "accepted") return status >= 200 && status <= 299 ? "accepted" : "ambiguous";
  if (body.kind === "unparseable") return "ambiguous";
  if (status === 400 && body.error === "invalid_request") return "definite_reject";
  if (status === 412 && body.error === "mode_mismatch") return "mode_mismatch";
  if (status === 429 && body.error === "rate_limited") return "retryable";
  if (status === 503 && body.error === "unavailable") return "retryable";
  if (status === 409 && body.error === "key_conflict") return "key_conflict";
  return "ambiguous";
}
