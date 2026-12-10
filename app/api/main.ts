// Real Node 26 entry point: `node app/api/main.ts` (type stripping, no build step, no path aliases).
import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { createApp, type AlertsPort } from "./app.ts";

const port = Number(process.env["PORT"] ?? "3000");

// Until the database adapter lands, alerts are accepted in memory.
const accepted = new Map<string, unknown>();
const alerts: AlertsPort = {
  createAlert(input) {
    const id = randomUUID();
    accepted.set(id, input);
    return Promise.resolve(id);
  },
};

const server = serve({ fetch: createApp({ alerts }).fetch, port }, (info) => {
  console.log(JSON.stringify({ msg: "api listening", port: info.port }));
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
