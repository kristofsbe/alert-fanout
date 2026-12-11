// Fan-out entry point: `node app/fanout/main.ts` (design.md flow 2).
// Each round re-claims open jobs (which renews the leases this process holds and takes free or
// expired ones), then runs one chunk per job. A chunk is one transaction: deliveries, outbox rows,
// counters and cursor. Several fan-out processes can run; a job is worked by its lease holder.
// Env: PG* (or DATABASE_URL), FANOUT_CHUNK_SIZE, FANOUT_BATCH_SIZE, FANOUT_LEASE_MS,
// FANOUT_MAX_JOBS, POLL_MS, OTEL_SPANS_FILE (optional: a span per chunk in the alert's trace).
import { z } from "zod";
import {
  alertTraceParent,
  claimFanoutJobs,
  FANOUT_LEASE_LOST,
  fanoutChunk,
} from "../../adapters/db/repo.ts";
import { databaseUrl, intVar, parseEnv } from "../config.ts";
import { createLog, errorFields, openDb, processId, runMain, sleep } from "../runtime.ts";
import { startSpan, startTracing, traceHeadersOf, tracingEnabled } from "../telemetry.ts";

const log = createLog("fanout");

runMain(log, async (s) => {
  startTracing("fanout");
  const env = parseEnv(
    z.object({
      FANOUT_CHUNK_SIZE: intVar(1000),
      FANOUT_BATCH_SIZE: intVar(250),
      FANOUT_LEASE_MS: intVar(30_000),
      FANOUT_MAX_JOBS: intVar(4),
      POLL_MS: intVar(250),
    }),
  );
  const sql = openDb(s, databaseUrl(), "fanout", 2);
  const owner = processId("fanout");
  log("fanout started", {
    owner,
    chunkSize: env.FANOUT_CHUNK_SIZE,
    batchSize: env.FANOUT_BATCH_SIZE,
  });

  while (!s.signal.aborted) {
    let jobs: string[];
    try {
      jobs = await claimFanoutJobs(sql, {
        owner,
        limit: env.FANOUT_MAX_JOBS,
        leaseUntil: new Date(Date.now() + env.FANOUT_LEASE_MS),
      });
    } catch (e) {
      log("claim failed", errorFields(e));
      await sleep(env.POLL_MS * 4, s.signal);
      continue;
    }
    if (jobs.length === 0) {
      await sleep(env.POLL_MS, s.signal);
      continue;
    }
    for (const alertId of jobs) {
      if (s.signal.aborted) break;
      const span = startSpan("fanout chunk", {
        parent: tracingEnabled()
          ? traceHeadersOf({ traceparent: await alertTraceParent(sql, alertId).catch(() => null) })
          : undefined,
        attributes: { "alert.id": alertId },
      });
      try {
        const r = await sql.begin((tx) =>
          fanoutChunk(tx, {
            alertId,
            chunkSize: env.FANOUT_CHUNK_SIZE,
            batchSize: env.FANOUT_BATCH_SIZE,
            owner,
          }),
        );
        span.setAttributes({
          "fanout.deliveries": r.inserted,
          "fanout.batches": r.batches,
          "fanout.done": r.done,
        });
        log("chunk", { alertId, ...r });
        if (r.done) log("fan-out done", { alertId });
      } catch (e) {
        span.fail(e);
        const lost = (e as { code?: unknown }).code === FANOUT_LEASE_LOST;
        log(lost ? "lease lost" : "chunk failed", { alertId, ...errorFields(e) });
      } finally {
        span.end();
      }
    }
  }
});
