// Real Node 26 entry point: `node app/fake-provider/main.ts`, one process per channel.
// Env: PORT, CHANNEL (sms|email|push), MODE (keyed|unkeyed), SEED (integer),
// RECEIPT_URL (optional), CHAOS_JSON (optional, partial ChaosConfig as JSON), OTEL_SPANS_FILE
// (optional: a span per POST /v1/messages, a child of the request's traceparent). Logs JSON lines.
import { serve } from "@hono/node-server";
import { z } from "zod";
import { Channel } from "../../contracts/alerts.ts";
import { ControlRequest, ProviderMode } from "../../contracts/fake-provider.ts";
import { startSpan, startTracing, traceHeadersOf } from "../telemetry.ts";
import { createFakeProvider } from "./app.ts";
import { DEFAULT_CHAOS, mergeChaos } from "./ledger.ts";

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
}

const Env = z.object({
  PORT: z.coerce.number().int().min(0).max(65_535).default(4000),
  CHANNEL: Channel,
  MODE: ProviderMode,
  SEED: z.coerce.number().int(),
  RECEIPT_URL: z.url().optional(),
  CHAOS_JSON: z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined || raw.trim() === "") return undefined;
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        ctx.addIssue({ code: "custom", message: "CHAOS_JSON is not valid JSON" });
        return z.NEVER;
      }
    })
    // Partial chaos; the merged config is validated below.
    .pipe(ControlRequest.shape.chaos),
});

const parsed = Env.safeParse(process.env);
if (!parsed.success) {
  log({
    msg: "invalid environment",
    issues: parsed.error.issues.map((i) => ({
      path: i.path.map(String).join("."),
      message: i.message,
    })),
  });
  process.exit(2);
}
const env = parsed.data;
const chaos = mergeChaos(DEFAULT_CHAOS, env.CHAOS_JSON);
if (!chaos.success) {
  log({
    msg: "invalid environment",
    issues: chaos.error.issues.map((i) => ({
      path: ["CHAOS_JSON", ...i.path.map(String)].join("."),
      message: i.message,
    })),
  });
  process.exit(2);
}

const provider = createFakeProvider({
  channel: env.CHANNEL,
  mode: env.MODE,
  seed: env.SEED,
  chaos: chaos.data,
  ...(env.RECEIPT_URL === undefined ? {} : { receiptUrl: env.RECEIPT_URL }),
  log,
});
provider.receipts.start();

/** Each send request in the sender's trace, with the status it answered. */
async function tracedFetch(req: Request): Promise<Response> {
  if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/messages") {
    return provider.app.fetch(req);
  }
  const span = startSpan("POST /v1/messages", {
    kind: "server",
    parent: traceHeadersOf(req.headers),
    attributes: { "provider.channel": env.CHANNEL, "provider.mode": env.MODE },
  });
  try {
    const res = await provider.app.fetch(req);
    span.setAttributes({ "http.response.status_code": res.status });
    return res;
  } finally {
    span.end();
  }
}

const tracing = startTracing(`fake-provider-${env.CHANNEL}`);
const fetchHandler = tracing ? tracedFetch : provider.app.fetch;
const server = serve({ fetch: fetchHandler, port: env.PORT }, (info) => {
  log({
    msg: "fake provider listening",
    port: info.port,
    channel: env.CHANNEL,
    mode: env.MODE,
    seed: env.SEED,
  });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    log({ msg: "shutting down", signal, pendingReceipts: provider.receipts.pendingReceipts });
    void provider.receipts.stop().finally(() => {
      server.close(() => process.exit(0));
      // Held (hung) responses would keep the server open; drop them.
      if ("closeAllConnections" in server) server.closeAllConnections();
    });
  });
}
