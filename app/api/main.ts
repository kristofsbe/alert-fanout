// API entry point: `node app/api/main.ts`.
// Env: PORT, PG* (or DATABASE_URL), RABBITMQ_ENDPOINT + RABBITMQ_USERNAME/PASSWORD (or AMQP_URL),
// PROGRESS_INTERVAL_MS, DB_POOL.
import { serve } from "@hono/node-server";
import { z } from "zod";
import { createBrokerPublisher } from "../../adapters/broker/publisher.ts";
import { alertExists, createAlert, listUnreachable, readProgress } from "../../adapters/db/repo.ts";
import { amqpUrl, databaseUrl, intVar, parseEnv } from "../config.ts";
import { createLog, errorFields, openBroker, openDb, runMain, untilAborted } from "../runtime.ts";
import { createApp } from "./app.ts";

const log = createLog("api");

runMain(log, async (s) => {
  const env = parseEnv(
    z.object({
      PORT: intVar(3000, 0, 65_535),
      PROGRESS_INTERVAL_MS: intVar(500),
      DB_POOL: intVar(10),
      RECEIPT_PUBLISH_TIMEOUT_MS: intVar(5000),
    }),
  );
  const sql = openDb(s, databaseUrl(), "api", env.DB_POOL);
  const conn = await openBroker(s, amqpUrl(), log);
  const publisher = createBrokerPublisher(conn);
  s.defer(() => publisher.close());

  const app = createApp({
    alerts: {
      createAlert: (input) => createAlert(sql, input),
      async progress(alertId) {
        if (!(await alertExists(sql, alertId))) return undefined;
        return readProgress(sql, alertId);
      },
      async unreachable(alertId, page) {
        if (!(await alertExists(sql, alertId))) return undefined;
        return listUnreachable(sql, { alertId, ...page });
      },
    },
    receipts: {
      publish: (r) => publisher.publishReceipt(r, { timeoutMs: env.RECEIPT_PUBLISH_TIMEOUT_MS }),
    },
    progressIntervalMs: env.PROGRESS_INTERVAL_MS,
    stop: s.signal,
    log,
  });

  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const srv = serve({ fetch: app.fetch, port: env.PORT }, (info) => {
      log("api listening", { port: info.port });
      resolve(srv);
    });
    srv.on("error", (e) => log("server error", errorFields(e)));
  });

  await untilAborted(s.signal);
  // Stop accepting, let in-flight requests finish; SSE streams end on the same signal.
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    if ("closeIdleConnections" in server) server.closeIdleConnections();
  });
});
