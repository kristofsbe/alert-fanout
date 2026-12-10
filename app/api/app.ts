// HTTP API (Hono 5). Every input is parsed at the edge: c.req.json() is `unknown` in Hono 5.
import { Hono } from "hono";
import { validator } from "hono/validator";
import type { ZodType } from "zod";
import {
  CreateAlertRequest,
  type CreateAlertAccepted,
  type ProblemBody,
} from "../../contracts/alerts.ts";

export type AlertsPort = {
  /** Persists the alert and its fan-out job in one transaction; returns the new alert id. */
  createAlert(input: CreateAlertRequest): Promise<string>;
};

function problem(error: string, issues?: ProblemBody["issues"]): ProblemBody {
  return issues === undefined ? { error } : { error, issues };
}

function parseJson<T>(schema: ZodType<T>) {
  return validator("json", (value, c) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      }));
      return c.json(problem("invalid request body", issues), 400);
    }
    return parsed.data;
  });
}

export function createApp(deps: { alerts: AlertsPort }) {
  const app = new Hono()
    .get("/health", (c) => c.json({ status: "ok" as const }))
    .post("/alerts", parseJson(CreateAlertRequest), async (c) => {
      const input = c.req.valid("json");
      const alertId = await deps.alerts.createAlert(input);
      const body: CreateAlertAccepted = { alertId, status: "accepted" };
      return c.json(body, 202);
    });

  app.onError((err, c) => {
    // Hono's json validator throws an HTTPException(400) for a body that is not JSON at all.
    if ("status" in err && err.status === 400) return c.json(problem("malformed JSON body"), 400);
    console.error(err);
    return c.json(problem("internal error"), 500);
  });
  app.notFound((c) => c.json(problem("not found"), 404));
  return app;
}

export type AppType = ReturnType<typeof createApp>;
