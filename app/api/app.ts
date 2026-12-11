// HTTP API (Hono 5). Every input is parsed at the edge: c.req.json() is `unknown` in Hono 5.
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { validator } from "hono/validator";
import { z, type ZodType } from "zod";
import {
  Channel,
  CreateAlertRequest,
  ResidentsQuery,
  type AlertDetail,
  type AlertProgress,
  type CreateAlertAccepted,
  type ProblemBody,
  type ReceiptQueued,
  type ResidentsPage,
  type UnreachablePage,
} from "../../contracts/alerts.ts";
import { Receipt } from "../../contracts/fake-provider.ts";

/** The area parsed as GeoJSON but is not a valid polygon (e.g. it intersects itself). */
export class InvalidAreaError extends Error {
  constructor() {
    super("area is not a valid polygon");
    this.name = "InvalidAreaError";
  }
}

export type AlertsPort = {
  /** Persists the alert and its fan-out job in one transaction; returns the new alert id.
   *  Throws InvalidAreaError when the database refuses the geometry. */
  createAlert(input: CreateAlertRequest): Promise<string>;
  /** Summed progress counters; undefined when the alert does not exist. */
  progress(alertId: string): Promise<AlertProgress | undefined>;
  /** Failed and unknown deliveries after `afterId`; undefined when the alert does not exist. */
  unreachable(
    alertId: string,
    page: { afterId: number; limit: number },
  ): Promise<UnreachablePage["items"] | undefined>;
  /** The stored area; undefined when the alert does not exist. */
  area(alertId: string): Promise<AlertDetail["area"] | undefined>;
};

export type ResidentsPort = {
  /** Up to `limit` residents inside the bbox (border included), by id. */
  inBbox(bbox: ResidentsQuery["bbox"], limit: number): Promise<ResidentsPage["items"]>;
};

export type ReceiptsPort = {
  /** Resolves once the broker confirmed the receipt on the receipts queue. */
  publish(receipt: Receipt): Promise<void>;
};

export type ApiDeps = {
  alerts: AlertsPort;
  residents: ResidentsPort;
  receipts: ReceiptsPort;
  /** How often the SSE stream re-reads the counters. @default 500 */
  progressIntervalMs?: number;
  /** Aborted on shutdown: open SSE streams end. */
  stop?: AbortSignal;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};

const KEEPALIVE_MS = 15_000;

function problem(error: string, issues?: ProblemBody["issues"]): ProblemBody {
  return issues === undefined ? { error } : { error, issues };
}

function parsed<T, K extends "json" | "param" | "query">(target: K, schema: ZodType<T>) {
  return validator(target, (value, c) => {
    const r = schema.safeParse(value);
    if (!r.success) {
      const issues = r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
      return c.json(problem(`invalid request ${target === "json" ? "body" : target}`, issues), 400);
    }
    return r.data;
  });
}

const AlertParam = z.object({ id: z.uuid() });
const ChannelParam = z.object({ channel: Channel });
const PageQuery = z.object({
  after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});

export function createApp(deps: ApiDeps) {
  const log = deps.log ?? ((msg, fields) => console.error(JSON.stringify({ msg, ...fields })));
  const intervalMs = deps.progressIntervalMs ?? 500;

  const app = new Hono()
    .get("/health", (c) => c.json({ status: "ok" as const }))
    .post("/alerts", parsed("json", CreateAlertRequest), async (c) => {
      const input = c.req.valid("json");
      let alertId: string;
      try {
        alertId = await deps.alerts.createAlert(input);
      } catch (err) {
        if (!(err instanceof InvalidAreaError)) throw err;
        const issue = {
          path: "area",
          message: "area must be a valid polygon without self-intersections",
        };
        return c.json(problem("invalid request body", [issue]), 400);
      }
      const body: CreateAlertAccepted = { alertId, status: "accepted" };
      return c.json(body, 202);
    })
    .get("/alerts/:id", parsed("param", AlertParam), async (c) => {
      const alertId = c.req.valid("param").id;
      const area = await deps.alerts.area(alertId);
      if (area === undefined) return c.json(problem("alert not found"), 404);
      const body: AlertDetail = { alertId, area };
      return c.json(body, 200);
    })
    .get("/alerts/:id/progress", parsed("param", AlertParam), async (c) => {
      const progress = await deps.alerts.progress(c.req.valid("param").id);
      if (progress === undefined) return c.json(problem("alert not found"), 404);
      return c.json(progress, 200);
    })
    .get("/alerts/:id/progress/stream", parsed("param", AlertParam), async (c) => {
      const { id } = c.req.valid("param");
      const first = await deps.alerts.progress(id);
      if (first === undefined) return c.json(problem("alert not found"), 404);
      return streamSSE(
        c,
        async (stream) => {
          // An event whenever the counters change (the first one at once), a comment line as
          // keep-alive otherwise. Ends when the client goes away or the API shuts down.
          let current: AlertProgress = first;
          let last = "";
          let seq = 0;
          let quietMs = 0;
          while (!stream.aborted && !stream.closed && !deps.stop?.aborted) {
            const data = JSON.stringify(current);
            if (data !== last) {
              seq += 1;
              await stream.writeSSE({ event: "progress", id: String(seq), data });
              last = data;
              quietMs = 0;
            } else if ((quietMs += intervalMs) >= KEEPALIVE_MS) {
              await stream.write(": keep-alive\n\n");
              quietMs = 0;
            }
            await stream.sleep(intervalMs);
            current = (await deps.alerts.progress(id)) ?? current;
          }
        },
        (e) => {
          log("progress stream failed", { alertId: id, error: String(e) });
        },
      );
    })
    .get(
      "/alerts/:id/unreachable",
      parsed("param", AlertParam),
      parsed("query", PageQuery),
      async (c) => {
        const { after, limit } = c.req.valid("query");
        const items = await deps.alerts.unreachable(c.req.valid("param").id, {
          afterId: after,
          limit,
        });
        if (items === undefined) return c.json(problem("alert not found"), 404);
        const lastItem = items.at(-1);
        const body: UnreachablePage = {
          items,
          nextAfter: items.length === limit && lastItem ? lastItem.deliveryId : null,
        };
        return c.json(body, 200);
      },
    )
    .get("/residents", parsed("query", ResidentsQuery), async (c) => {
      const { bbox, limit } = c.req.valid("query");
      // One more than asked: tells whether more residents lie inside the bbox.
      const found = await deps.residents.inBbox(bbox, limit + 1);
      const body: ResidentsPage = { items: found.slice(0, limit), truncated: found.length > limit };
      return c.json(body, 200);
    })
    .post(
      "/receipts/:channel",
      parsed("param", ChannelParam),
      parsed("json", Receipt),
      async (c) => {
        const { channel } = c.req.valid("param");
        const receipt = c.req.valid("json");
        if (receipt.channel !== channel) {
          return c.json(problem("receipt channel does not match the path"), 400);
        }
        try {
          await deps.receipts.publish(receipt);
        } catch (e) {
          // Not queued: a 5xx makes the provider retry (at-least-once).
          log("receipt publish failed", {
            channel,
            receiptId: receipt.receiptId,
            error: String(e),
          });
          return c.json(problem("receipt not queued; retry"), 503);
        }
        const body: ReceiptQueued = { status: "queued" };
        return c.json(body, 202);
      },
    );

  app.onError((err, c) => {
    // Hono's json validator throws an HTTPException(400) for a body that is not JSON at all.
    if ("status" in err && err.status === 400) return c.json(problem("malformed JSON body"), 400);
    log("request failed", { method: c.req.method, path: c.req.path, error: String(err) });
    return c.json(problem("internal error"), 500);
  });
  app.notFound((c) => c.json(problem("not found"), 404));
  return app;
}

export type AppType = ReturnType<typeof createApp>;
