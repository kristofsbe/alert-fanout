// Reaper entry point: `node app/reaper/main.ts` (design.md flow 6).
// Periodically applies the lease-expiry rows of the attempt table. Keyed deliveries go back to
// queued(n + 1) in new outbox batches (origin 'reaper'), which the dispatcher publishes like any
// other batch; unkeyed ones become unknown. Safe to run several: rows are locked SKIP LOCKED.
// Env: PG* (or DATABASE_URL), REAP_INTERVAL_MS, REAP_LIMIT, REAP_BATCH_SIZE.
import { z } from "zod";
import { reapExpiredLeases } from "../../adapters/db/repo.ts";
import { databaseUrl, intVar, parseEnv } from "../config.ts";
import { createLog, errorFields, openDb, runMain, sleep } from "../runtime.ts";

const log = createLog("reaper");

runMain(log, async (s) => {
  const env = parseEnv(
    z.object({
      REAP_INTERVAL_MS: intVar(1_000),
      REAP_LIMIT: intVar(1_000),
      REAP_BATCH_SIZE: intVar(250),
    }),
  );
  const sql = openDb(s, databaseUrl(), "reaper", 1);
  log("reaper started", { intervalMs: env.REAP_INTERVAL_MS });

  while (!s.signal.aborted) {
    try {
      const reaped = await reapExpiredLeases(sql, {
        limit: env.REAP_LIMIT,
        batchSize: env.REAP_BATCH_SIZE,
      });
      if (reaped.length > 0) {
        const byState: Record<string, number> = {};
        for (const r of reaped) byState[r.state] = (byState[r.state] ?? 0) + 1;
        log("leases reaped", {
          count: reaped.length,
          byState,
          batches: [...new Set(reaped.filter((r) => r.state === "queued").map((r) => r.batchId))],
        });
        // More may be waiting past the limit: go again at once.
        if (reaped.length >= env.REAP_LIMIT) continue;
      }
    } catch (e) {
      log("reap failed", errorFields(e));
    }
    await sleep(env.REAP_INTERVAL_MS, s.signal);
  }
});
