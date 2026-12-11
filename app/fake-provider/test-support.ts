// Fixtures for the fake-provider unit tests (synthetic data only).
import { createHash } from "node:crypto";
import type { Channel } from "../../contracts/alerts.ts";
import { EXPECTED_MODE_HEADER, type SendMessageRequest } from "../../contracts/fake-provider.ts";
import type { FakeProvider } from "./app.ts";

export const T0 = Date.UTC(2026, 0, 1);

/** A manual clock. */
export function clock(start = T0) {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
  };
}

/** Delivery key for a synthetic (alert, resident, channel). */
export function key(n: number, channel: Channel = "sms"): string {
  return createHash("sha256").update(`alert-${n}:resident-${n}:${channel}`).digest("hex");
}

export function message(
  k: string,
  channel: Channel = "sms",
  body = "Test alert body.",
): SendMessageRequest {
  return { channel, to: "+32000000000", title: "Test alert", body, clientReference: k };
}

/**
 * POST /v1/messages. The expected-mode header defaults to the provider's live mode; `headers`
 * overrides it (and every other header).
 */
export function send(
  p: Pick<FakeProvider, "app" | "ledger">,
  k: string,
  body: unknown = message(k),
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    p.app.request("/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": k,
        [EXPECTED_MODE_HEADER]: p.ledger.config.mode,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}
