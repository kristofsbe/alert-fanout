// Applies adapters/db/migrations/NNNN_name.sql in order, each in its own transaction, and records
// them in schema_migrations. Idempotent: applied files are skipped, an applied file whose
// content changed is an error. Concurrent runs serialize on an advisory lock.
//
//   DATABASE_URL=postgres://<owner>@host/db [AF_APP_PASSWORD=...] node adapters/db/migrate.ts
//
// Sets the af_app login password from AF_APP_PASSWORD on every run. Without it the documented
// local default from compose.yaml is used, so never run without it outside a local stack.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createDb, type Db, type Queryable } from "./client.ts";

export const MIGRATIONS_DIR = resolve(import.meta.dirname, "migrations");
const LOCAL_APP_PASSWORD = "local-only";
const LOCK_KEY = 7_311_204_001;

export type Migration = { version: string; name: string; sql: string; checksum: string };

export async function loadMigrations(dir: string = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const out: Migration[] = [];
  for (const file of files) {
    const match = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(file);
    if (!match?.[1] || !match[2])
      throw new Error(`migration file name must be NNNN_name.sql: ${file}`);
    const sql = await readFile(join(dir, file), "utf8");
    out.push({
      version: match[1],
      name: match[2],
      sql,
      checksum: createHash("sha256").update(sql).digest("hex"),
    });
  }
  return out;
}

export type MigrateOptions = { appPassword?: string; dir?: string };

/** Returns the versions applied by this run (empty when the schema was up to date). */
export async function migrate(sql: Db, options: MigrateOptions = {}): Promise<string[]> {
  const migrations = await loadMigrations(options.dir);
  const applied: string[] = [];
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${LOCK_KEY}::int8)`;
    await tx`
      create table if not exists schema_migrations (
        version text primary key,
        name text not null,
        checksum text not null,
        applied_at timestamptz not null default now()
      )`;
  });
  for (const m of migrations) {
    await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${LOCK_KEY}::int8)`;
      const [row] = await tx<{ checksum: string }[]>`
        select checksum from schema_migrations where version = ${m.version}`;
      if (row) {
        if (row.checksum !== m.checksum)
          throw new Error(`migration ${m.version}_${m.name} changed after it was applied`);
        return;
      }
      await tx.unsafe(m.sql);
      await tx`
        insert into schema_migrations (version, name, checksum)
        values (${m.version}, ${m.name}, ${m.checksum})`;
      applied.push(m.version);
    });
  }
  // The password never appears in SQL text: it travels as a parameter into a session setting
  // that is local to this transaction.
  const password = options.appPassword ?? LOCAL_APP_PASSWORD;
  await sql.begin(async (tx) => {
    await tx`select set_config('af.app_password', ${password}, true)`;
    await tx.unsafe(`
      do $$ begin
        execute format('alter role af_app password %L', current_setting('af.app_password'));
      end $$`);
  });
  return applied;
}

const CHANNELS = ["sms", "email", "push"] as const;
const MODES = ["keyed", "unkeyed"] as const;
export type ChannelModes = Partial<Record<(typeof CHANNELS)[number], (typeof MODES)[number]>>;

/** Parses `sms=keyed,email=unkeyed,push=keyed`; throws on an unknown channel or mode. */
export function parseChannelModes(text: string): ChannelModes {
  const out: ChannelModes = {};
  for (const part of text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)) {
    const [channel, mode, ...rest] = part.split("=").map((p) => p.trim());
    const ch = CHANNELS.find((c) => c === channel);
    const md = MODES.find((m) => m === mode);
    if (!ch || !md || rest.length > 0) throw new Error(`CHANNEL_MODES: bad entry "${part}"`);
    out[ch] = md;
  }
  return out;
}

/**
 * Sets each channel's delivery mode. It must match the provider behind the channel (workers
 * refuse to start otherwise); alerts freeze the mode when they are created.
 */
export async function setChannelModes(sql: Queryable, modes: ChannelModes): Promise<void> {
  for (const [channel, mode] of Object.entries(modes)) {
    await sql`update channel_settings set mode = ${mode}::delivery_mode where channel = ${channel}::channel`;
  }
}

if (import.meta.main) {
  const url = process.env["DATABASE_URL"];
  if (!url) {
    console.error("DATABASE_URL (the owner role) is required");
    process.exit(2);
  }
  const sql = createDb(url, { max: 1, applicationName: "alert-fanout-migrate" });
  try {
    const password = process.env["AF_APP_PASSWORD"];
    const applied = await migrate(sql, password === undefined ? {} : { appPassword: password });
    console.log(applied.length ? `applied ${applied.join(", ")}` : "schema up to date");
    // Deploy-time configuration: CHANNEL_MODES="sms=keyed,email=unkeyed,push=keyed".
    const modes = process.env["CHANNEL_MODES"];
    if (modes !== undefined) {
      const parsed = parseChannelModes(modes);
      await setChannelModes(sql, parsed);
      console.log(`channel modes: ${JSON.stringify(parsed)}`);
    }
  } finally {
    await sql.end();
  }
}
