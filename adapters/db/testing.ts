// Integration-test support: one PostGIS container per test file (same image as compose.yaml),
// migrated once into a template database; each test group gets a fresh copy of it.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { createDb, withCredentials, type Db } from "./client.ts";
import { migrate } from "./migrate.ts";

const OWNER = "af_owner";
const LOCAL_PASSWORD = "local-only";
const TEMPLATE = "af_template";
const COMPOSE_FILE = resolve(import.meta.dirname, "..", "..", "compose.yaml");

export function composePostgresImage(): string {
  const compose = readFileSync(COMPOSE_FILE, "utf8");
  const image = /^\s*image:\s*(postgis\/postgis:\S+@sha256:[0-9a-f]{64})\s*$/m.exec(compose)?.[1];
  if (!image) throw new Error("no digest-pinned postgis image in compose.yaml");
  return image;
}

export type TestDb = {
  /** Owner connection (migrations, fixtures that need direct writes). */
  owner: Db;
  /** af_app connection: what the API and workers use. */
  app: Db;
  ownerUrl: string;
  appUrl: string;
  end(): Promise<void>;
};

export type TestPostgres = {
  container: StartedPostgreSqlContainer;
  /** A new database cloned from the migrated template. */
  freshDb(options?: { appMax?: number }): Promise<TestDb>;
  stop(): Promise<void>;
};

export async function startPostgres(): Promise<TestPostgres> {
  const container = await new PostgreSqlContainer(composePostgresImage())
    .withUsername(OWNER)
    .withPassword(LOCAL_PASSWORD)
    .withDatabase("alert_fanout")
    .withCommand(["postgres", "-c", "max_connections=200", "-c", "fsync=off"])
    .start();
  const baseUrl = container.getConnectionUri();
  const admin = createDb(baseUrl, { max: 1 });
  await admin.unsafe(`create database ${TEMPLATE} template template_postgis`);
  const templateUrl = dbUrl(baseUrl, TEMPLATE);
  const t = createDb(templateUrl, { max: 1 });
  await migrate(t, { appPassword: LOCAL_PASSWORD });
  await t.end();
  const opened: TestDb[] = [];

  return {
    container,
    async freshDb(options = {}) {
      const name = `t_${randomBytes(6).toString("hex")}`;
      await admin.unsafe(`create database ${name} template ${TEMPLATE}`);
      const ownerUrl = dbUrl(baseUrl, name);
      const appUrl = withCredentials(ownerUrl, "af_app", LOCAL_PASSWORD);
      const owner = createDb(ownerUrl, { max: 4 });
      const app = createDb(appUrl, { max: options.appMax ?? 10 });
      const db: TestDb = {
        owner,
        app,
        ownerUrl,
        appUrl,
        async end() {
          await Promise.all([owner.end(), app.end()]);
        },
      };
      opened.push(db);
      return db;
    },
    async stop() {
      await Promise.all(opened.map((d) => d.end()));
      await admin.end();
      await container.stop();
    },
  };
}

function dbUrl(base: string, database: string): string {
  const u = new URL(base);
  u.pathname = `/${database}`;
  return u.toString();
}
