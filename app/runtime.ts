// Shared process plumbing for the entry points: JSON-line logs, graceful shutdown, sleeps that
// end on shutdown, a worker identity, and the crash failpoints the proof scenarios use.
import { hostname } from "node:os";
import { writeSync } from "node:fs";
import { Connection } from "rabbitmq-client";
import { createClient } from "redis";
import { createDb, type Db } from "../adapters/db/client.ts";
import { declareTopology } from "../adapters/broker/topology.ts";
import { ConfigError, type Failpoint } from "./config.ts";

export type Log = (msg: string, fields?: Record<string, unknown>) => void;

/** One JSON object per line on stdout. Callers never pass URLs or credentials. */
export function createLog(role: string): Log {
  return (msg, fields = {}) => {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      role,
      pid: process.pid,
      msg,
      ...fields,
    });
    // Synchronous, so the line is written even when a failpoint SIGKILLs the process next.
    writeSync(1, `${line}\n`);
  };
}

export function errorFields(e: unknown): Record<string, unknown> {
  if (e instanceof ConfigError) return { error: e.message, issues: e.issues };
  if (e instanceof Error) {
    const code = (e as { code?: unknown }).code;
    return { error: `${e.name}: ${e.message}`, ...(code === undefined ? {} : { code }) };
  }
  return { error: String(e) };
}

/** Owner id for leases: unique per process. */
export function processId(role: string): string {
  return `${role}@${hostname()}:${process.pid}`;
}

/** Resolves after `ms`, or at once when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Runs at most `n` of the given tasks at a time (FIFO). */
export function createLimiter(n: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    // A finishing task hands its slot straight to the next waiter, so `active` never passes n.
    if (active >= n) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

/** Resolves when `signal` aborts (at once if it already has). */
export function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}

export type Shutdown = {
  /** Aborts on SIGTERM or SIGINT: stop taking new work. */
  readonly signal: AbortSignal;
  /** Registers cleanup (run in reverse order after the main loop returns). */
  defer(fn: () => unknown): void;
};

/**
 * Runs `main` until it returns (normally after `signal` aborted), runs the deferred cleanups and
 * exits 0. A startup error or a crash of `main` exits 1. If cleanup hangs past `graceMs` after
 * the signal, exits 1.
 */
export function runMain(
  log: Log,
  main: (s: Shutdown) => Promise<void>,
  graceMs = Number(process.env["SHUTDOWN_GRACE_MS"] ?? "30000"),
): void {
  const controller = new AbortController();
  const cleanups: (() => unknown)[] = [];
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => {
      log("stopping", { signal: sig });
      controller.abort();
      setTimeout(() => {
        log("shutdown grace period exceeded", { graceMs });
        process.exit(1);
      }, graceMs).unref();
    });
  }
  const finish = async (code: number) => {
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch (e) {
        log("cleanup failed", errorFields(e));
      }
    }
    log("stopped", { exitCode: code });
    process.exit(code);
  };
  main({ signal: controller.signal, defer: (fn) => cleanups.push(fn) }).then(
    () => finish(0),
    (e: unknown) => {
      log("fatal", errorFields(e));
      return finish(1);
    },
  );
}

/** A database pool closed on shutdown. */
export function openDb(s: Shutdown, url: string, role: string, max = 10): Db {
  const sql = createDb(url, { max, applicationName: `alert-fanout-${role}` });
  s.defer(() => sql.end({ timeout: 5 }));
  return sql;
}

/** A broker connection with the topology declared, closed on shutdown. */
export async function openBroker(s: Shutdown, url: string, log: Log): Promise<Connection> {
  const conn = new Connection({
    url,
    retryLow: 200,
    retryHigh: 2000,
    connectionName: "alert-fanout",
  });
  conn.on("error", (e) => log("broker connection error", errorFields(e)));
  s.defer(() => conn.close());
  await conn.onConnect(30_000);
  await declareTopology(conn);
  return conn;
}

/** A Valkey client, closed on shutdown. */
export async function openValkey(s: Shutdown, url: string, log: Log) {
  const client = createClient({ url });
  client.on("error", (e: unknown) => log("valkey error", errorFields(e)));
  await client.connect();
  s.defer(() => client.close());
  return client;
}

/**
 * Crash failpoint: the returned function counts hits of `name` and SIGKILLs this process on the
 * FAILPOINT_AT-th one when FAILPOINT names it. A no-op otherwise.
 */
export function failpoint(name: Failpoint["FAILPOINT"], config: Failpoint, log: Log): () => void {
  if (config.FAILPOINT !== name) return () => {};
  let hits = 0;
  return () => {
    hits += 1;
    if (hits !== config.FAILPOINT_AT) return;
    log("failpoint: SIGKILL", { failpoint: name, hit: hits });
    process.kill(process.pid, "SIGKILL");
  };
}
