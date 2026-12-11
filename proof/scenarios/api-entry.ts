// Spike 3 as a standing scenario: Hono 5 + Zod through the real Node 26 entry point.
// Starts `node app/api/main.ts` (no build, no path aliases) against PostgreSQL and RabbitMQ from
// compose.yaml and drives it over HTTP, including typed `hc` calls and malformed requests.
import { resolve } from "node:path";
import { hc } from "hono/client";
import type { AppType } from "../../app/api/app.ts";
import { createDb } from "../../adapters/db/client.ts";
import { migrate } from "../../adapters/db/migrate.ts";
import {
  AlertProgress,
  CreateAlertAccepted,
  type CreateAlertRequest,
} from "../../contracts/alerts.ts";
import { composeUp } from "../lib/compose.ts";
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
  covers: [
    "app/api/**",
    "app/config.ts",
    "app/runtime.ts",
    "contracts/**",
    "package.json",
    "pnpm-lock.yaml",
    ".node-version",
  ],
  async run(ctx) {
    const stack = await composeUp(ctx, ["postgres", "rabbitmq"]);
    const owner = createDb(stack.postgresUrl ?? "", { max: 1 });
    ctx.onCleanup(() => owner.end());
    await migrate(owner, { appPassword: "local-only" });
    const pg = new URL(stack.postgresUrl ?? "");
    const amqp = new URL(stack.amqpUrl ?? "");

    const port = await ctx.freePort();
    const base = `http://127.0.0.1:${port}`;
    const api = startNode(ctx, "api", resolve(import.meta.dirname, "../../app/api/main.ts"), {
      PORT: String(port),
      PGHOST: pg.hostname,
      PGPORT: pg.port,
      PGDATABASE: "alert_fanout",
      PGUSER: "af_app",
      PGPASSWORD: "local-only",
      RABBITMQ_ENDPOINT: `amqp://${amqp.host}`,
      RABBITMQ_USERNAME: "af",
      RABBITMQ_PASSWORD: "local-only",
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

    if (createdBody.success) {
      const id = createdBody.data.alertId;
      const progress = await client.alerts[":id"].progress.$get({ param: { id } });
      const progressBody = AlertProgress.safeParse(await progress.json());
      ctx.assert(
        "typed hc GET /alerts/:id/progress returns the new alert's progress",
        progress.status === 200 && progressBody.success && progressBody.data.alertId === id,
        progressBody.success ? progressBody.data : progressBody.error.issues,
      );
    }
    const missing = await client.alerts[":id"].progress.$get({
      param: { id: "00000000-0000-7000-8000-000000000000" },
    });
    const notUuid = await fetch(`${base}/alerts/not-a-uuid/progress`);
    ctx.assert(
      "unknown alert id gets 404, a malformed one 400",
      missing.status === 404 && notUuid.status === 400,
      { missing: missing.status, notUuid: notUuid.status },
    );
    const receiptPost = (path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const receipt = {
      receiptId: "r-1",
      providerMessageId: "pm-1",
      clientReference: "a".repeat(64),
      channel: "sms",
      status: "delivered",
      sequence: 2,
      occurredAt: new Date().toISOString(),
    };
    const badSequence = await receiptPost("/receipts/sms", { ...receipt, sequence: 1 });
    const wrongChannel = await receiptPost("/receipts/email", receipt);
    const queued = await receiptPost("/receipts/sms", receipt);
    ctx.assert(
      "POST /receipts/:channel: 400 for a contract violation or a channel mismatch, 202 once queued",
      badSequence.status === 400 && wrongChannel.status === 400 && queued.status === 202,
      { badSequence: badSequence.status, wrongChannel: wrongChannel.status, queued: queued.status },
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

    // A bow-tie passes the GeoJSON schema; PostGIS refuses it (CHECK ST_IsValid). Must be 400, not 500.
    const bowtie = await fetch(`${base}/alerts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        area: {
          type: "Polygon",
          coordinates: [
            [
              [4.7, 50.87],
              [4.71, 50.88],
              [4.71, 50.87],
              [4.7, 50.88],
              [4.7, 50.87],
            ],
          ],
        },
        message: { title: "x", body: "y" },
        channels: ["sms"],
      }),
    });
    const bowtieBody = (await bowtie.json()) as { issues?: { path: string }[] };
    ctx.assert(
      "self-intersecting area gets 400 naming area (database check mapped, not a 500)",
      bowtie.status === 400 && bowtieBody.issues?.[0]?.path === "area",
      bowtieBody,
    );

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
