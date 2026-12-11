// Receipt consumer entry point: `node app/receipts/main.ts` (design.md flow 5).
// Each receipt from the receipts queue goes to apply_receipt, which deduplicates and orders them;
// the message is acked after the transaction committed. A database error requeues it.
// Env: PG* (or DATABASE_URL), RABBITMQ_* (or AMQP_URL), RECEIPTS_PREFETCH.
import { z } from "zod";
import { consumeReceipts } from "../../adapters/broker/consumer.ts";
import { DEFAULT_DELIVERY_LIMIT } from "../../adapters/broker/topology.ts";
import { applyReceipt, type ReceiptResult } from "../../adapters/db/repo.ts";
import { amqpUrl, databaseUrl, intVar, parseEnv } from "../config.ts";
import { createLog, errorFields, openBroker, openDb, runMain, untilAborted } from "../runtime.ts";

const log = createLog("receipts");

runMain(log, async (s) => {
  const env = parseEnv(z.object({ RECEIPTS_PREFETCH: intVar(20), STATS_MS: intVar(5_000) }));
  const sql = openDb(s, databaseUrl(), "receipts", env.RECEIPTS_PREFETCH);
  const conn = await openBroker(s, amqpUrl(), log);

  const counts: Record<ReceiptResult, number> = {
    applied: 0,
    duplicate: 0,
    stale: 0,
    contradictory: 0,
    orphan: 0,
  };
  let reported = "";
  const stats = setInterval(() => {
    const now = JSON.stringify(counts);
    if (now !== reported) log("receipts applied", { ...counts });
    reported = now;
  }, env.STATS_MS);
  s.defer(() => clearInterval(stats));

  const consumer = consumeReceipts(conn, {
    prefetch: env.RECEIPTS_PREFETCH,
    deliveryLimit: DEFAULT_DELIVERY_LIMIT,
    async handler({ body }) {
      const result = await applyReceipt(sql, body);
      counts[result] += 1;
      if (result === "contradictory" || result === "orphan") {
        log(`receipt ${result}`, {
          channel: body.channel,
          receiptId: body.receiptId,
          status: body.status,
        });
      }
    },
    onError: (e, verdict) => log("receipt handler error", { verdict, ...errorFields(e) }),
  });
  log("receipts consumer started", { prefetch: env.RECEIPTS_PREFETCH });

  await untilAborted(s.signal);
  // Cancel the subscription, wait for handlers in flight; unacked prefetched messages return.
  await consumer.close();
  log("receipts applied", { ...counts });
});
