// Classifies what a channel worker saw from POST /v1/messages (docs/fake-provider-contract.md).
// Only a 2xx proves acceptance. Only a 4xx or 503 proves non-acceptance. Anything else is uncertain.

export type ProviderResult =
  | { readonly kind: "response"; readonly status: number; readonly replayed?: boolean }
  | { readonly kind: "network_error"; readonly error: "timeout" | "reset" };

/**
 * accepted: the provider holds the message (202, or 200 replayed in keyed mode).
 * definite_reject: not accepted, and retrying the same request cannot help (400, 409, other 4xx).
 * retryable: not accepted, a later retry may succeed (429, 503).
 * ambiguous: may or may not be accepted (500, other 5xx, 1xx/3xx, timeout, reset).
 */
export type ProviderClass = "accepted" | "definite_reject" | "retryable" | "ambiguous";

export function classifyProviderResult(result: ProviderResult): ProviderClass {
  if (result.kind === "network_error") return "ambiguous";
  const { status } = result;
  if (status >= 200 && status <= 299) return "accepted";
  if (status === 429 || status === 503) return "retryable";
  if (status >= 400 && status <= 499) return "definite_reject";
  return "ambiguous";
}
