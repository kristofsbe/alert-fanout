// Migration entry point for a deployed stack: `node app/migrate/main.ts`, e.g. as a one-off ECS
// task inside the VPC (the database is private). Same as adapters/db/migrate.ts, but takes the
// connection from PG* (what the ECS task definitions inject) as well as DATABASE_URL.
// Env: PG* (or DATABASE_URL) as the owner role, AF_APP_PASSWORD (optional), CHANNEL_MODES
// ("sms=keyed,email=unkeyed,push=keyed": must match the fake providers and the workers'
// PROVIDER_MODE, or the workers refuse to start).
import { createDb, type Db } from "../../adapters/db/client.ts";
import { migrate, parseChannelModes, setChannelModes } from "../../adapters/db/migrate.ts";
import { databaseUrl } from "../config.ts";
import { createLog, errorFields } from "../runtime.ts";

const log = createLog("migrate");
let sql: Db | undefined;
try {
  sql = createDb(databaseUrl(), { max: 1, applicationName: "alert-fanout-migrate" });
  const password = process.env["AF_APP_PASSWORD"];
  const applied = await migrate(sql, password === undefined ? {} : { appPassword: password });
  log("migrated", { applied });
  const modes = process.env["CHANNEL_MODES"];
  if (modes !== undefined) {
    const parsed = parseChannelModes(modes);
    await setChannelModes(sql, parsed);
    log("channel modes set", { modes: parsed });
  }
} catch (e) {
  log("migration failed", errorFields(e));
  process.exitCode = 1;
} finally {
  await sql?.end();
}
