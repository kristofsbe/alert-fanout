// Fake SMS / email / push provider (Hono 5). One instance per channel. Contract:
// docs/fake-provider-contract.md and contracts/fake-provider.ts. All state is in the ledger;
// this file only parses input, calls the ledger, waits the drawn latency and answers.
import { Hono } from "hono";
import { validator } from "hono/validator";
import type { Channel } from "../../contracts/alerts.ts";
import {
  ControlRequest,
  DeliveryKeyHex,
  EXPECTED_MODE_HEADER,
  SendMessageRequest,
  type ProviderHealth,
  type ProviderMode,
  type SendMessageError,
} from "../../contracts/fake-provider.ts";
import { FakeLedger, type ChaosPatch, type RngFactory } from "./ledger.ts";
import { createReceiptEmitter, type PostReceipt, type Timers } from "./receipts.ts";

export type FakeProviderOptions = {
  channel: Channel;
  mode: ProviderMode;
  seed: number;
  chaos?: ChaosPatch;
  receiptUrl?: string;
  /** Clock in epoch ms. Default Date.now. */
  now?: () => number;
  /** Waits before a response (latency, hang). Default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** PRNG factory; default mulberry32. */
  rng?: RngFactory;
  /** Receipt transport; default fetch with a 5 s timeout. */
  postReceipt?: PostReceipt;
  /** Timers for the receipt emitter's interval; default real timers. */
  timers?: Timers;
  log?: (event: Record<string, unknown>) => void;
};

const IDEMPOTENCY_KEY = "idempotency-key";

/** A send error always names the ledger attempt that produced it. */
function errorBody(
  error: SendMessageError["error"],
  attemptSeq: number,
  retryAfterSeconds?: number,
): SendMessageError {
  return retryAfterSeconds === undefined
    ? { error, attemptSeq }
    : { error, attemptSeq, retryAfterSeconds };
}

/**
 * Errors with no ledger attempt (control requests, unexpected failures). They carry no
 * attemptSeq, so they never parse as SendMessageError and never prove non-acceptance.
 */
type PlainError = {
  error: "invalid_request" | "internal" | "not_found";
  issues?: { path: string; message: string }[];
};

function issuesOf(error: { issues: { path: PropertyKey[]; message: string }[] }) {
  return error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
}

function stringField(value: unknown, field: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const v = (value as Record<string, unknown>)[field];
  return typeof v === "string" ? v : null;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createFakeProvider(opts: FakeProviderOptions) {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const log = opts.log;
  const ledger = new FakeLedger({
    channel: opts.channel,
    mode: opts.mode,
    seed: opts.seed,
    ...(opts.chaos === undefined ? {} : { chaos: opts.chaos }),
    ...(opts.receiptUrl === undefined ? {} : { receiptUrl: opts.receiptUrl }),
    ...(opts.rng === undefined ? {} : { rng: opts.rng }),
  });
  const receipts = createReceiptEmitter({
    ledger,
    now,
    ...(opts.postReceipt === undefined ? {} : { post: opts.postReceipt }),
    ...(opts.timers === undefined ? {} : { timers: opts.timers }),
    ...(log === undefined ? {} : { log }),
  });

  function invalid(key: string | null, clientReference: string | null): SendMessageError {
    const attemptSeq = ledger.recordInvalid(key, clientReference, now());
    log?.({ msg: "attempt", result: "invalid", attemptSeq });
    return errorBody("invalid_request", attemptSeq);
  }

  const app = new Hono()
    .get("/v1/health", (c) => {
      const body: ProviderHealth = {
        status: "ok",
        channel: ledger.config.channel,
        mode: ledger.config.mode,
      };
      return c.json(body);
    })
    .get("/v1/ledger", (c) => c.json(ledger.snapshot()))
    .post(
      "/v1/_control",
      validator("json", (value, c) => {
        const parsed = ControlRequest.safeParse(value);
        if (parsed.success) return parsed.data;
        const body: PlainError = { error: "invalid_request", issues: issuesOf(parsed.error) };
        return c.json(body, 400);
      }),
      (c) => {
        const req = c.req.valid("json");
        const applied = ledger.control(req);
        if (!applied.ok) {
          const body: PlainError = { error: "invalid_request", issues: applied.issues };
          return c.json(body, 400);
        }
        log?.({ msg: "control", ...req });
        return c.json({ ...ledger.config, pendingReceipts: ledger.pendingReceipts }, 200);
      },
    )
    .post(
      "/v1/messages",
      // Mode first, before the key, the body and the quota: a sender that relies on another mode
      // (or names none) must not get anything accepted.
      validator("header", (headers, c) => {
        const providerMode = ledger.config.mode;
        if (headers[EXPECTED_MODE_HEADER] !== providerMode) {
          const key = headers[IDEMPOTENCY_KEY] ?? null;
          const attemptSeq = ledger.recordModeMismatch(key, now());
          log?.({ msg: "attempt", result: "mode_mismatch", attemptSeq });
          const body: SendMessageError = { error: "mode_mismatch", attemptSeq, providerMode };
          return c.json(body, 412);
        }
        return {};
      }),
      validator("header", (headers, c) => {
        const key = headers[IDEMPOTENCY_KEY];
        if (key === undefined || !DeliveryKeyHex.safeParse(key).success) {
          return c.json(invalid(key ?? null, null), 400);
        }
        return { [IDEMPOTENCY_KEY]: key } as { "idempotency-key": string };
      }),
      validator("json", (value, c) => {
        const parsed = SendMessageRequest.safeParse(value);
        if (!parsed.success || parsed.data.channel !== ledger.config.channel) {
          const key = c.req.header(IDEMPOTENCY_KEY) ?? null;
          return c.json(invalid(key, stringField(value, "clientReference")), 400);
        }
        return parsed.data;
      }),
      async (c) => {
        const key = c.req.valid("header")[IDEMPOTENCY_KEY];
        const d = ledger.send(key, c.req.valid("json"), now());
        log?.({
          msg: "attempt",
          result: d.result,
          attemptSeq: d.attemptSeq,
          key: key.slice(0, 12),
        });
        if (d.delayMs > 0) await sleep(d.delayMs);
        switch (d.result) {
          case "accepted":
          case "accepted_then_hung":
            return c.json(d.accepted, 202);
          case "replayed":
            return c.json(d.accepted, 200);
          case "key_conflict":
            return c.json(errorBody("key_conflict", d.attemptSeq), 409);
          case "rate_limited":
            c.header("Retry-After", String(d.retryAfterSeconds));
            return c.json(errorBody("rate_limited", d.attemptSeq, d.retryAfterSeconds), 429);
          case "failed_before_accept":
            return c.json(errorBody("unavailable", d.attemptSeq), 503);
          case "accepted_then_failed":
            return c.json(errorBody("internal", d.attemptSeq), 500);
        }
      },
    );

  app.onError((err, c) => {
    // Hono's json validator throws an HTTPException(400) for a body that is not JSON at all.
    if ("status" in err && err.status === 400) {
      if (c.req.method === "POST" && c.req.path === "/v1/messages") {
        return c.json(invalid(c.req.header(IDEMPOTENCY_KEY) ?? null, null), 400);
      }
      return c.json({ error: "invalid_request" } satisfies PlainError, 400);
    }
    log?.({ msg: "unhandled error", error: String(err) });
    return c.json({ error: "internal" } satisfies PlainError, 500);
  });
  app.notFound((c) => c.json({ error: "not_found" } satisfies PlainError, 404));

  return { app, ledger, receipts };
}

export type FakeProvider = ReturnType<typeof createFakeProvider>;
export type FakeProviderApp = FakeProvider["app"];
