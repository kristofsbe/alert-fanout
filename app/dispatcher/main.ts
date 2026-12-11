// Dispatcher entry point: `node app/dispatcher/main.ts` (design.md flow 3).
// Leases unpublished outbox batches, publishes each to its channel queue (confirmed, mandatory)
// and marks it published only after the confirm. A failed publish leaves the batch to be claimed
// again when its lease expires; a crash after the confirm republishes it, which is harmless.
// Env: PG* (or DATABASE_URL), RABBITMQ_* (or AMQP_URL), DISPATCH_LIMIT, DISPATCH_LEASE_MS,
// PUBLISH_TIMEOUT_MS, POLL_MS, FAILPOINT=after_broker_confirm, FAILPOINT_AT, OTEL_SPANS_FILE
// (optional: a span per published batch in the alert's trace; its context goes in the message
// headers).
import { z } from "zod";
import { createBrokerPublisher } from "../../adapters/broker/publisher.ts";
import { alertTraceParent, claimBatches, markBatchPublished } from "../../adapters/db/repo.ts";
import { amqpUrl, databaseUrl, Failpoint, intVar, parseEnv } from "../config.ts";
import {
  createLog,
  errorFields,
  failpoint,
  openBroker,
  openDb,
  processId,
  runMain,
  sleep,
} from "../runtime.ts";
import { startSpan, startTracing, traceHeadersOf, tracingEnabled } from "../telemetry.ts";

const log = createLog("dispatcher");

runMain(log, async (s) => {
  startTracing("dispatcher");
  const env = parseEnv(
    z.object({
      DISPATCH_LIMIT: intVar(50),
      DISPATCH_LEASE_MS: intVar(15_000),
      PUBLISH_TIMEOUT_MS: intVar(5_000),
      POLL_MS: intVar(100),
    }),
  );
  const afterConfirm = failpoint("after_broker_confirm", parseEnv(Failpoint), log);
  const sql = openDb(s, databaseUrl(), "dispatcher", 2);
  const conn = await openBroker(s, amqpUrl(), log);
  const publisher = createBrokerPublisher(conn);
  s.defer(() => publisher.close());
  const owner = processId("dispatcher");
  log("dispatcher started", { owner });

  while (!s.signal.aborted) {
    let batches;
    try {
      batches = await claimBatches(sql, {
        owner,
        limit: env.DISPATCH_LIMIT,
        leaseUntil: new Date(Date.now() + env.DISPATCH_LEASE_MS),
      });
    } catch (e) {
      log("claim failed", errorFields(e));
      await sleep(env.POLL_MS * 10, s.signal);
      continue;
    }
    if (batches.length === 0) {
      await sleep(env.POLL_MS, s.signal);
      continue;
    }
    // Finish every claimed batch even when stopping: each takes one confirm round trip.
    for (const b of batches) {
      const span = startSpan("publish batch", {
        kind: "producer",
        parent: tracingEnabled()
          ? traceHeadersOf({
              traceparent: await alertTraceParent(sql, b.alertId).catch(() => null),
            })
          : undefined,
        attributes: { "alert.id": b.alertId, "batch.id": b.id, "batch.channel": b.channel },
      });
      try {
        await publisher.publishBatch(
          { batchId: b.id, alertId: b.alertId, channel: b.channel },
          { timeoutMs: env.PUBLISH_TIMEOUT_MS, afterConfirm, headers: span.headers },
        );
        const marked = await markBatchPublished(sql, { batchId: b.id, owner });
        log("batch published", { batchId: b.id, channel: b.channel, origin: b.origin, marked });
      } catch (e) {
        span.fail(e);
        log("publish failed", { batchId: b.id, ...errorFields(e) });
      } finally {
        span.end();
      }
    }
  }
});
