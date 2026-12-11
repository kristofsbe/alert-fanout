// The local showcase stack, shared by the demo launcher (main.ts) and the recording (record.ts):
// Compose services, migration, synthetic residents, three fake providers with light chaos, every
// role as its real entry point, and the built UI behind `vite preview` with /api proxied to the
// API. The start-up and environment are ui-send's (proof/scenarios/ui-send.ts), through the same
// proof/lib helpers; a small context object stands in for the proof runner's.
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { seedResidents } from "../../adapters/db/seed.ts";
import type { Channel } from "../../contracts/alerts.ts";
import type { ChaosConfig, ProviderMode } from "../../contracts/fake-provider.ts";
import { killPid, waitForHttp } from "../../proof/lib/process.ts";
import { seededRng, type ScenarioContext } from "../../proof/lib/scenario.ts";
import {
  CALM,
  startApi,
  startProvider,
  startRole,
  startStack,
  type ProviderProc,
} from "../../proof/lib/stack.ts";

export const CHANNELS: Channel[] = ["sms", "email", "push"];
const MODES: Record<Channel, ProviderMode> = { sms: "keyed", email: "unkeyed", push: "keyed" };

/** OpenFreeMap's free, keyless basemap style (OpenStreetMap data). */
export const OPENFREEMAP_POSITRON = "https://tiles.openfreemap.org/styles/positron";

// As ui-send: email allows one attempt, so a 503 before acceptance fails the delivery, a hung
// acceptance without a receipt stays unknown, and CALM's terminalFailed fails some receipts.
const CHAOS: Record<Channel, Partial<ChaosConfig>> = {
  sms: { ...CALM, latencyMs: { min: 2, max: 10 }, failBeforeAccept: 0.05 },
  email: {
    ...CALM,
    latencyMs: { min: 2, max: 10 },
    failBeforeAccept: 0.08,
    hangAfterAccept: 0.01,
    hangMs: 2_500,
    noReceipt: 0.3,
  },
  push: { ...CALM, latencyMs: { min: 2, max: 10 } },
};

const root = resolve(import.meta.dirname, "../..");
const uiDir = join(root, "app", "ui");
/** Vite itself (the build vite-plus ships), so the UI server is one process, killed by its PID. */
const vite = join(uiDir, "node_modules", "vite", "dist", "vite", "bin", "vite.js");

export type ShowcaseOptions = {
  residents: number;
  seed: number;
  /** Compose project name (unique on a shared host). */
  project: string;
  /** Build-time VITE_BASEMAP_STYLE; undefined keeps the offline blank style. */
  basemap: string | undefined;
  /** Per-channel send rate of each worker. */
  ratePerSecond: number;
  /** Progress lines while starting. */
  say: (line: string) => void;
  /** Receives `stop` before anything starts, so Ctrl-C during start-up also cleans up. */
  onStop?: (stop: () => Promise<void>) => void;
};

export type Showcase = {
  uiBase: string;
  apiBase: string;
  logDir: string;
  /** Stops every child by PID, then `docker compose down -v` for the project. Idempotent. */
  stop(): Promise<void>;
};

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() =>
        typeof addr === "object" && addr ? res(addr.port) : rej(new Error("no port")),
      );
    });
  });
}

const exited = (child: ChildProcess) =>
  new Promise<number | null>((r) => {
    if (child.exitCode !== null) r(child.exitCode);
    else child.once("exit", (code) => r(code));
  });

export async function startShowcase(o: ShowcaseOptions): Promise<Showcase> {
  const logDir = mkdtempSync(join(tmpdir(), `${o.project}-`));
  const cleanups: (() => Promise<void> | void)[] = [];
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      // Reverse order: UI and roles first, the Compose project (down -v) last.
      for (const fn of [...cleanups].reverse()) {
        try {
          await fn();
        } catch (e) {
          o.say(`cleanup: ${String(e)}`);
        }
      }
    })());
  o.onStop?.(stop);

  const ctx: ScenarioContext = {
    scenario: "demo",
    seed: o.seed,
    rng: seededRng(o.seed),
    outDir: logDir,
    project: o.project,
    assert(name, ok, details) {
      if (!ok) throw new Error(`${name}: ${JSON.stringify(details)}`);
    },
    async time(name, fn) {
      const t0 = performance.now();
      const out = await fn();
      o.say(`${name}: ${((performance.now() - t0) / 1000).toFixed(1)} s`);
      return out;
    },
    onCleanup(fn) {
      // Started after stop began (start-up was still running): clean it up at once.
      if (stopping)
        void Promise.resolve()
          .then(fn)
          .catch(() => {});
      else cleanups.push(fn);
    },
    recordImage: () => Promise.resolve(),
    freePort,
    artifact(name, content) {
      const p = join(logDir, name);
      writeFileSync(p, content);
      return p;
    },
    log(message, data) {
      o.say(data === undefined ? message : `${message} ${JSON.stringify(data)}`);
    },
  };

  try {
    o.say(`logs: ${logDir}`);
    const stack = await startStack(ctx, MODES);
    await ctx.time(`seed ${o.residents} synthetic residents`, async () => {
      await seedResidents(stack.owner, { count: o.residents, seed: o.seed });
      await stack.owner`update channel_settings set max_attempts = 1 where channel = 'email'`;
    });

    const api = await startApi(ctx, stack);
    const providers = {} as Record<Channel, ProviderProc>;
    for (const [i, ch] of CHANNELS.entries()) {
      providers[ch] = await startProvider(ctx, {
        channel: ch,
        mode: MODES[ch],
        seed: o.seed * 10 + i,
        receiptUrl: `${api.base}/receipts/${ch}`,
        chaos: CHAOS[ch],
      });
    }
    const env: Record<string, string> = {
      ...stack.env,
      FAKE_SMS_URL: providers.sms.base,
      FAKE_EMAIL_URL: providers.email.base,
      FAKE_PUSH_URL: providers.push.base,
    };
    await startRole(ctx, "receipts", "receipts", env);
    await startRole(ctx, "reaper", "reaper", env);
    await startRole(ctx, "dispatcher", "dispatcher", env);
    await startRole(ctx, "fanout", "fanout", {
      ...env,
      FANOUT_CHUNK_SIZE: "200",
      FANOUT_BATCH_SIZE: "50",
    });
    for (const ch of CHANNELS) {
      await startRole(ctx, `worker-${ch}`, "worker", {
        ...env,
        CHANNEL: ch,
        PROVIDER_MODE: MODES[ch],
        QUOTA_RATE_PER_SECOND: String(o.ratePerSecond),
        QUOTA_BURST: "10",
        WORKER_CONCURRENCY: "8",
        SEND_TIMEOUT_MS: "800",
        LEASE_MS: "30000",
      });
    }
    o.say("roles: api, 3 fake providers, receipts, reaper, dispatcher, fanout, 3 workers");

    const startVite = (name: string, args: string[], viteEnv: Record<string, string>) => {
      const log = createWriteStream(join(logDir, `${name}.log`));
      const child = spawn(process.execPath, [vite, ...args], {
        cwd: uiDir,
        env: { ...process.env, ...viteEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.pipe(log);
      child.stderr.pipe(log);
      ctx.onCleanup(() => killPid(child, "SIGKILL"));
      return child;
    };
    const build = startVite("ui-build", ["build"], { VITE_BASEMAP_STYLE: o.basemap ?? "" });
    const code = await ctx.time("ui build", () => exited(build));
    if (code !== 0) throw new Error(`vite build exited ${code}; see ${logDir}/ui-build.log`);
    const uiPort = await freePort();
    const uiBase = `http://127.0.0.1:${uiPort}`;
    startVite("ui", ["preview", "--host", "127.0.0.1", "--port", String(uiPort), "--strictPort"], {
      API_URL: api.base,
    });
    await waitForHttp(`${uiBase}/`, 30_000);
    return { uiBase, apiBase: api.base, logDir, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
