// Spike 3 as a standing scenario: Hono 5 + Zod through the real Node 26 entry point.
// Starts `node app/api/main.ts` (no build, no path aliases) and drives it over HTTP,
// including a typed `hc` call and malformed requests.
import { resolve } from "node:path";
import { hc } from "hono/client";
import type { AppType } from "../../app/api/app.ts";
import type { CreateAlertRequest } from "../../contracts/alerts.ts";
import { killPid, startNode, waitForHttp } from "../lib/process.ts";
import { defineScenario } from "../lib/scenario.ts";

const square: CreateAlertRequest["area"] = {
  type: "Polygon",
  coordinates: [
    [
      [4.7, 50.87],
      [4.71, 50.87],
      [4.71, 50.88],
      [4.7, 50.88],
      [4.7, 50.87],
    ],
  ],
};

export default defineScenario({
  name: "api-entry",
  description:
    "API starts from the real Node entry point; typed client call; malformed input gets 400",
  covers: ["app/api/**", "contracts/**", "package.json", "pnpm-lock.yaml", ".node-version"],
  async run(ctx) {
    const port = await ctx.freePort();
    const base = `http://127.0.0.1:${port}`;
    const api = startNode(ctx, "api", resolve(import.meta.dirname, "../../app/api/main.ts"), {
      PORT: String(port),
    });
    await ctx.time("startup", () => waitForHttp(`${base}/health`));
    ctx.assert("api starts from node app/api/main.ts", true, {
      pid: api.pid,
      node: process.version,
    });

    const client = hc<AppType>(base);

    const health = await client.health.$get();
    const healthBody = await health.json();
    ctx.assert(
      "typed hc GET /health",
      health.status === 200 && healthBody.status === "ok",
      healthBody,
    );

    const created = await ctx.time("post-alert", () =>
      client.alerts.$post({
        json: {
          area: square,
          message: { title: "Test alert", body: "Synthetic test message." },
          channels: ["sms", "push"],
        },
      }),
    );
    const createdBody = created.status === 202 ? await created.json() : undefined;
    ctx.assert(
      "typed hc POST /alerts returns 202 with an alert id",
      createdBody?.status === "accepted",
      createdBody,
    );

    const notJson = await fetch(`${base}/alerts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"area": ',
    });
    const notJsonBody = (await notJson.json()) as unknown;
    ctx.assert("syntactically broken JSON gets 400", notJson.status === 400, notJsonBody);

    const openRing = {
      area: {
        type: "Polygon",
        coordinates: [
          [
            [4.7, 50.87],
            [4.71, 50.87],
            [4.71, 50.88],
            [4.7, 50.88],
          ],
        ],
      },
      message: { title: "x", body: "y" },
      channels: ["sms", "sms", "fax"],
    };
    const invalid = await fetch(`${base}/alerts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(openRing),
    });
    const invalidBody = (await invalid.json()) as { issues?: { path: string }[] };
    const paths = new Set(invalidBody.issues?.map((i) => i.path));
    ctx.assert(
      "schema-invalid body gets 400 naming each bad field",
      invalid.status === 400 &&
        paths.has("area.coordinates.0") &&
        [...paths].some((p) => p.startsWith("channels")),
      invalidBody,
    );

    const extra = await fetch(`${base}/alerts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        area: square,
        message: { title: "x", body: "y" },
        channels: ["sms"],
        priority: "high",
      }),
    });
    ctx.assert("unknown top-level field gets 400 (strict object)", extra.status === 400);

    const wrongType = await fetch(`${base}/alerts`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    ctx.assert("non-JSON content type gets 400", wrongType.status === 400, {
      status: wrongType.status,
    });

    await killPid(api.child, "SIGTERM");
    ctx.assert("api exits cleanly on SIGTERM", api.child.exitCode === 0, {
      exitCode: api.child.exitCode,
    });
  },
});
