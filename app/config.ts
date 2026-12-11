// Environment for every entry point, parsed with Zod. Names follow infra/terraform/ecs.tf:
// PG* for PostgreSQL, RABBITMQ_ENDPOINT + RABBITMQ_USERNAME/RABBITMQ_PASSWORD for the broker,
// VALKEY_URL, FAKE_<CHANNEL>_URL, ROLE, PORT. DATABASE_URL and AMQP_URL are accepted as
// alternatives for local runs. Values are never logged, only the names of invalid variables.
import { z } from "zod";
import { Channel } from "../contracts/alerts.ts";

type Env = Record<string, string | undefined>;

const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

/** Positive integer with a default; "" counts as unset. */
export const intVar = (fallback: number, min = 1, max = 3_600_000) =>
  z.preprocess((v) => (v === "" ? undefined : v), int(min, max).default(fallback));

const Database = z.union([
  z.object({ DATABASE_URL: z.url() }).transform((e) => e.DATABASE_URL),
  z
    .object({
      PGHOST: z.string().min(1),
      PGPORT: int(1, 65_535).default(5432),
      PGDATABASE: z.string().min(1),
      PGUSER: z.string().min(1),
      PGPASSWORD: z.string().default(""),
      PGSSLMODE: z.enum(["disable", "prefer", "require", "verify-full"]).optional(),
    })
    .transform((e) => {
      const u = new URL("postgres://placeholder");
      u.hostname = e.PGHOST;
      u.port = String(e.PGPORT);
      u.pathname = `/${encodeURIComponent(e.PGDATABASE)}`;
      u.username = encodeURIComponent(e.PGUSER);
      u.password = encodeURIComponent(e.PGPASSWORD);
      if (e.PGSSLMODE) u.searchParams.set("sslmode", e.PGSSLMODE);
      return u.toString();
    }),
]);

const Broker = z.union([
  z.object({ AMQP_URL: z.url() }).transform((e) => e.AMQP_URL),
  z
    .object({
      RABBITMQ_ENDPOINT: z.url(),
      RABBITMQ_USERNAME: z.string().min(1),
      RABBITMQ_PASSWORD: z.string().min(1),
    })
    .transform((e) => {
      const u = new URL(e.RABBITMQ_ENDPOINT);
      u.username = encodeURIComponent(e.RABBITMQ_USERNAME);
      u.password = encodeURIComponent(e.RABBITMQ_PASSWORD);
      return u.toString();
    }),
]);

const Valkey = z.object({ VALKEY_URL: z.url() }).transform((e) => e.VALKEY_URL);

export class ConfigError extends Error {
  override readonly name = "ConfigError";
  readonly issues: { path: string; message: string }[];
  constructor(issues: { path: string; message: string }[]) {
    super(`invalid environment: ${issues.map((i) => i.path || "(root)").join(", ")}`);
    this.issues = issues;
  }
}

/** Parses or throws ConfigError with variable names and messages only (no values). */
export function parseEnv<T>(schema: z.ZodType<T>, env: Env = process.env): T {
  const r = schema.safeParse(env);
  if (r.success) return r.data;
  throw new ConfigError(
    r.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
  );
}

export const databaseUrl = (env: Env = process.env): string => parseEnv(Database, env);
export const amqpUrl = (env: Env = process.env): string => parseEnv(Broker, env);
export const valkeyUrl = (env: Env = process.env): string => parseEnv(Valkey, env);

/** CHANNEL, or the channel in ROLE=worker-<channel> (the ECS service name). */
export function workerChannel(env: Env = process.env): Channel {
  const raw = env["CHANNEL"] ?? /^worker-(\w+)$/.exec(env["ROLE"] ?? "")?.[1];
  return parseEnv(z.object({ CHANNEL: Channel }), { CHANNEL: raw }).CHANNEL;
}

/** FAKE_<CHANNEL>_URL or PROVIDER_URL: the provider this worker calls. */
export function providerUrl(channel: Channel, env: Env = process.env): string {
  const name = `FAKE_${channel.toUpperCase()}_URL`;
  const raw = env[name] || env["PROVIDER_URL"];
  return parseEnv(z.object({ [name]: z.url() }), { [name]: raw })[name] as string;
}

/** Process failpoint (proof scenarios only): FAILPOINT=<name>, FAILPOINT_AT=<n>th hit (default 1). */
export const Failpoint = z.object({
  FAILPOINT: z.enum(["after_broker_confirm", "after_provider_accept"]).optional(),
  FAILPOINT_AT: intVar(1),
});
export type Failpoint = z.infer<typeof Failpoint>;
