// postgres.js connection factory. int8 values (ids, counters) are read as numbers and throw if
// one is ever past Number.MAX_SAFE_INTEGER.
import postgres, { type ISql, type Options, type Sql } from "postgres";

function int8(raw: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new RangeError(`int8 value ${raw} is not a safe integer`);
  return n;
}

const types = { int8: { from: [20], parse: int8 } };
export type DbTypes = { int8: number };
export type Db = Sql<DbTypes>;
/** A pool, a transaction or a reserved connection. */
export type Queryable = ISql<DbTypes>;

export type DbOptions = {
  /** Pool size. @default 10 */
  max?: number;
  applicationName?: string;
  /** Extra postgres.js options. */
  extra?: Omit<Options<typeof types>, "types">;
};

export function createDb(url: string, options: DbOptions = {}): Db {
  return postgres(url, {
    ...options.extra,
    max: options.max ?? 10,
    types,
    onnotice: () => {},
    connection: { application_name: options.applicationName ?? "alert-fanout" },
  }) as unknown as Db;
}

/** A URL with the user and password replaced (for the af_app login). */
export function withCredentials(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  return u.toString();
}
