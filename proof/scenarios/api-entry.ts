// Spike 3 as a standing scenario: Hono 5 + Zod through the real Node 26 entry point.
// Starts `node app/api/main.ts` (no build, no path aliases) and drives it over HTTP,
// including a typed `hc` call and malformed requests.
import { resolve } from "node:path";
import { hc } from "hono/client";
import type { AppType } from "../../app/api/app.ts";
import { CreateAlertAccepted, type CreateAlertRequest } from "../../contracts/alerts.ts";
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
    const createdRaw: unknown = await created.json();
    const createdBody = CreateAlertAccepted.safeParse(createdRaw);
    ctx.assert(
      "typed hc POST /alerts returns 202 with a body that parses as CreateAlertAccepted",
      created.status === 202 && createdBody.success,
      createdRaw,
    );

    const notJson = await fetch(`${base}/alerts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"area": ',
    });
    const notJsonBody = (await notJson.json()) as unknown;
    ctx.assert("syntactically broken JSON gets 400", notJson.status === 400, notJsonBody);

    const post = (body: unknown) =>
      fetch(`${base}/alerts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const issuePaths = async (res: Response) =>
      new Set(((await res.json()) as { issues?: { path: string }[] }).issues?.map((i) => i.path));
    const message = { title: "x", body: "y" };
    const openRingArea = {
      type: "Polygon",
      coordinates: [
        [
          [4.7, 50.87],
          [4.71, 50.87],
          [4.71, 50.88],
          [4.7, 50.88],
        ],
      ],
    };

    const openRing = await post({ area: openRingArea, message, channels: ["sms"] });
    const openRingPaths = await issuePaths(openRing);
    ctx.assert(
      "open ring gets 400 naming area.coordinates.0",
      openRing.status === 400 &&
        openRingPaths.has("area.coordinates.0") &&
        openRingPaths.size === 1,
      [...openRingPaths],
    );

    const duplicate = await post({ area: square, message, channels: ["sms", "sms"] });
    const duplicatePaths = await issuePaths(duplicate);
    ctx.assert(
      "duplicate channels get 400 naming channels",
      duplicate.status === 400 && duplicatePaths.has("channels") && duplicatePaths.size === 1,
      [...duplicatePaths],
    );

    const unknownChannel = await post({ area: square, message, channels: ["fax"] });
    const unknownPaths = await issuePaths(unknownChannel);
    ctx.assert(
      "unknown channel gets 400 naming channels.0",
      unknownChannel.status === 400 && unknownPaths.has("channels.0") && unknownPaths.size === 1,
      [...unknownPaths],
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
