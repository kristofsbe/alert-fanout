// Child-process helpers for scenarios: start a real entry point, wait for it, kill it by PID.
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import type { ScenarioContext } from "./scenario.ts";

export type Started = { child: ChildProcess; pid: number; logPath: string };

export function startNode(
  ctx: ScenarioContext,
  name: string,
  entry: string,
  env: Record<string, string>,
): Started {
  const logPath = join(ctx.outDir, `${name}.log`);
  const log = createWriteStream(logPath);
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  if (child.pid === undefined) throw new Error(`${name}: failed to start`);
  const pid = child.pid;
  ctx.onCleanup(() => killPid(child, "SIGKILL"));
  return { child, pid, logPath };
}

/** Kills one process by PID (never by name pattern). */
export function killPid(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill(signal);
  });
}

export async function waitForHttp(url: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${url}: ${String(last)}`);
}
