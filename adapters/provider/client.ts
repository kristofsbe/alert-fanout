// HTTP client for a provider that follows docs/fake-provider-contract.md. It only reports what it
// saw, in the shape core/provider-result.ts classifies; it never retries. The key is the branded
// DeliveryIdempotencyKey, sent as `Idempotency-Key` and as `clientReference` from the same value.
// Every send names the mode the caller relies on (`Expected-Provider-Mode`); the provider refuses
// a send for another mode with 412 before accepting anything.
import type { Channel } from "../../contracts/alerts.ts";
import {
  EXPECTED_MODE_HEADER,
  ProviderHealth,
  SendMessageAccepted,
  SendMessageError,
  type ProviderMode,
  type SendMessageRequest,
} from "../../contracts/fake-provider.ts";
import type { DeliveryIdempotencyKey } from "../../core/key.ts";
import type { ProviderBody, ProviderResult } from "../../core/provider-result.ts";

/** The message without `clientReference`: the client sets it from the key. */
export type ProviderMessage = Omit<SendMessageRequest, "clientReference">;

export type ProviderSend = {
  /** Input for `classifyProviderResult`. */
  readonly result: ProviderResult;
  /** Set only for a 2xx with a SendMessageAccepted body. */
  readonly providerMessageId: string | null;
  /** From a parsed SendMessageError (429), else null. */
  readonly retryAfterSeconds: number | null;
  /** The provider's live mode, from a parsed SendMessageError (412 mode_mismatch), else null. */
  readonly providerMode: ProviderMode | null;
};

/** The provider's live channel and mode (GET /v1/health). */
export type ProviderInfo = { readonly channel: Channel; readonly mode: ProviderMode };

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type ProviderClientOptions = {
  /** e.g. `http://127.0.0.1:4010`; `/v1/messages` is resolved against it. */
  baseUrl: string;
  /** The mode the caller relies on; sent with every message. */
  expectedMode: ProviderMode;
  /** Default: global fetch. Tests inject the in-process fake provider. */
  fetch?: Fetch;
};

export type ProviderClient = {
  send(
    key: DeliveryIdempotencyKey,
    message: ProviderMessage,
    options: {
      readonly timeoutMs: number;
      /** Extra request headers (trace context); they cannot replace the key or the mode. */
      readonly headers?: Readonly<Record<string, string>>;
    },
  ): Promise<ProviderSend>;
  /** Throws ProviderUnavailableError unless a contract health body arrives in time. */
  info(options: { readonly timeoutMs: number }): Promise<ProviderInfo>;
};

class SendTimeout extends Error {
  override readonly name = "SendTimeout";
}

/** No usable GET /v1/health answer: network error, timeout, non-200 or a non-contract body. */
export class ProviderUnavailableError extends Error {
  override readonly name = "ProviderUnavailableError";
}

type ParsedBody = {
  body: ProviderBody;
  accepted: SendMessageAccepted | null;
  error: SendMessageError | null;
};

const UNPARSEABLE: ParsedBody = { body: { kind: "unparseable" }, accepted: null, error: null };

/** Only a body that parses with a contract schema counts; anything else is `unparseable`. */
function parseBody(text: string): ParsedBody {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return UNPARSEABLE;
  }
  const accepted = SendMessageAccepted.safeParse(json);
  if (accepted.success) {
    return {
      body: { kind: "accepted", replayed: accepted.data.replayed },
      accepted: accepted.data,
      error: null,
    };
  }
  const error = SendMessageError.safeParse(json);
  if (error.success) {
    return { body: { kind: "error", error: error.data.error }, accepted: null, error: error.data };
  }
  return UNPARSEABLE;
}

export function createProviderClient(opts: ProviderClientOptions): ProviderClient {
  const doFetch: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const url = new URL("/v1/messages", opts.baseUrl).toString();
  const healthUrl = new URL("/v1/health", opts.baseUrl).toString();

  return {
    async info({ timeoutMs }) {
      let res: Response;
      let text: string;
      try {
        const signal = AbortSignal.timeout(timeoutMs);
        res = await doFetch(healthUrl, { method: "GET", signal });
        // Racing the signal keeps the timeout for a body that stalls after the headers.
        text = await Promise.race([
          res.text(),
          new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]);
      } catch (e) {
        throw new ProviderUnavailableError(`GET /v1/health: ${String(e)}`);
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      const health = ProviderHealth.safeParse(json);
      if (res.status !== 200 || !health.success) {
        throw new ProviderUnavailableError(`GET /v1/health: ${res.status}, not a health body`);
      }
      return { channel: health.data.channel, mode: health.data.mode };
    },

    async send(key, message, { timeoutMs, headers = {} }) {
      const request: SendMessageRequest = { ...message, clientReference: key };
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      // The timer covers the whole exchange (headers and body). Racing it, not only aborting,
      // keeps the timeout even for a fetch implementation that ignores the signal.
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const e = new SendTimeout(`no complete response within ${timeoutMs} ms`);
          controller.abort(e);
          reject(e);
        }, timeoutMs);
      });
      const exchange = (async () => {
        const res = await doFetch(url, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
            "idempotency-key": key,
            [EXPECTED_MODE_HEADER]: opts.expectedMode,
          },
          body: JSON.stringify(request),
          signal: controller.signal,
        });
        return { status: res.status, text: await res.text() };
      })();
      exchange.catch(() => {}); // may settle after the timeout won the race
      try {
        const { status, text } = await Promise.race([exchange, timeout]);
        const parsed = parseBody(text);
        const is2xx = status >= 200 && status <= 299;
        return {
          result: { kind: "response", status, body: parsed.body },
          providerMessageId: is2xx && parsed.accepted ? parsed.accepted.providerMessageId : null,
          retryAfterSeconds: parsed.error?.retryAfterSeconds ?? null,
          providerMode: parsed.error?.providerMode ?? null,
        };
      } catch (e) {
        // Anything that kept a complete response from arriving is ambiguous: the provider may
        // have accepted before the connection broke.
        const error = e instanceof SendTimeout || controller.signal.aborted ? "timeout" : "reset";
        return {
          result: { kind: "network_error", error },
          providerMessageId: null,
          retryAfterSeconds: null,
          providerMode: null,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
