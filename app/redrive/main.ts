// Redrive entry point: `node app/redrive/main.ts <queue>... [--limit N]` (docs/design.md, "Dead
// letters"). Moves the messages in `<queue>.dlq` back to `<queue>` for the running consumers.
// Run it once the cause of the dead-lettering is fixed; safe to repeat. In the stack, as a one-off
// task like the migration. Exit 1 if any queue failed.
// Env: RABBITMQ_* (or AMQP_URL).
import { Connection } from "rabbitmq-client";
import { redrive } from "../../adapters/broker/redrive.ts";
import { declareTopology } from "../../adapters/broker/topology.ts";
import { amqpUrl } from "../config.ts";
import { createLog, errorFields } from "../runtime.ts";
import { parseRedriveArgs } from "./args.ts";

const log = createLog("redrive");
let conn: Connection | undefined;
try {
  const args = parseRedriveArgs(process.argv.slice(2));
  conn = new Connection({ url: amqpUrl(), connectionName: "alert-fanout-redrive" });
  conn.on("error", (e) => log("broker connection error", errorFields(e)));
  await conn.onConnect(30_000);
  await declareTopology(conn);
  for (const queue of args.queues) {
    try {
      const r = await redrive(conn, queue, args.limit === undefined ? {} : { limit: args.limit });
      log("redriven", r);
    } catch (e) {
      log("redrive failed", { queue, ...errorFields(e) });
      process.exitCode = 1;
    }
  }
} catch (e) {
  log("redrive failed", errorFields(e));
  process.exitCode = 1;
} finally {
  await conn?.close();
}
