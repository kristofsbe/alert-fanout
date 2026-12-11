// The operator UI end to end in a real browser (Playwright Chromium, video + trace): the stack as
// in alert-send (small town, every role a real entry point), the built UI behind `vite preview`
// with /api proxied to the API. The operator draws two adjacent parcels with the editor's
// keyboard coordinate fields, sees the API's validation error for a missing title, sends, and
// watches the counters. The UI's final counters must equal the API's progress JSON and a recount
// of the deliveries; the UI's unreachable list, paged, must equal the API's list.
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { seedResidents } from "../../adapters/db/seed.ts";
import {
  CreateAlertAccepted,
  CreateAlertRequest,
  type AlertProgress,
  type Channel,
  type ProgressCounts,
} from "../../contracts/alerts.ts";
import type { ChaosConfig, ProviderMode } from "../../contracts/fake-provider.ts";
import { killPid, waitForHttp } from "../lib/process.ts";
import { defineScenario, type ScenarioContext } from "../lib/scenario.ts";
import {
  CALM,
  assertOracle,
  emitted,
  listUnreachable,
  pause,
  readDeliveries,
  readLedger,
  readProgress,
  receiptCopies,
  recount,
  sameJson,
  startApi,
  startProvider,
  startRole,
  startStack,
  until,
  type ProviderProc,
} from "../lib/stack.ts";

const RESIDENTS = 2000;
/** The same town as alert-send. */
const RESIDENT_SEED = 20261211;
const CHANNELS: Channel[] = ["sms", "email", "push"];
const MODES: Record<Channel, ProviderMode> = { sms: "keyed", email: "unkeyed", push: "keyed" };
const SETTLE_TIMEOUT_MS = 180_000;
const UI_TIMEOUT_MS = 20_000;
const root = resolve(import.meta.dirname, "../..");
const uiDir = join(root, "app", "ui");
/** Vite itself (the build vite-plus ships), so the UI server is one process, killed by its PID. */
const vite = join(uiDir, "node_modules", "vite", "dist", "vite", "bin", "vite.js");

// Two parcels in EPSG:3812 metres, typed into the editor: A (4 x 5 km) and B (3 x 3 km) east of
// it, sharing the lower 3 km of A's east side. The area is their union: one polygon.
const PARCELS: [number, number][][] = [
  [
    [654300, 688300],
    [658300, 688300],
    [658300, 693300],
    [654300, 693300],
  ],
  [
    [658300, 688300],
    [661300, 688300],
    [661300, 691300],
    [658300, 691300],
  ],
];

// Light chaos with something to list as unreachable: email allows one attempt, so a 503 before
// acceptance fails the delivery, and a hung acceptance without a receipt stays unknown.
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

/** Runs `vite <args>` in app/ui; output into <outDir>/<name>.log. */
function startVite(
  ctx: ScenarioContext,
  name: string,
  args: string[],
  env: Record<string, string>,
): ChildProcess {
  const log = createWriteStream(join(ctx.outDir, `${name}.log`));
  const child = spawn(process.execPath, [vite, ...args], {
    cwd: uiDir,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  ctx.onCleanup(() => killPid(child, "SIGKILL"));
  return child;
}

const exited = (child: ChildProcess) =>
  new Promise<number | null>((r) => {
    if (child.exitCode !== null) r(child.exitCode);
    else child.once("exit", (code) => r(code));
  });

/** Residents the page's resident map loaded for its view (data-residents, set once loaded). */
async function residentDots(page: Page): Promise<number> {
  const map = page.locator("section.resident-map:not([data-residents=''])");
  await map.waitFor();
  return Number(await map.getAttribute("data-residents"));
}

type UiCounters = Record<string, ProgressCounts>;

/** The counters table as the operator sees it: row per channel (and "total"), cell per counter. */
async function readUiCounters(page: Page): Promise<UiCounters> {
  return page
    .locator("table.counters tbody tr")
    .evaluateAll((trs) =>
      Object.fromEntries(
        trs.map((tr) => [
          tr.getAttribute("data-channel") ?? "",
          Object.fromEntries(
            [...tr.querySelectorAll("td[data-counter]")].map((td) => [
              td.getAttribute("data-counter") ?? "",
              Number(td.textContent),
            ]),
          ),
        ]),
      ),
    ) as Promise<UiCounters>;
}

/** The API progress in the UI table's shape. */
function asUiCounters(p: AlertProgress): UiCounters {
  const out: UiCounters = {};
  for (const { channel, ...counts } of p.channels) out[channel] = counts;
  out["total"] = p.totals;
  return out;
}

/** Same counters, key order ignored. */
const sameCounters = (a: UiCounters, b: UiCounters) => {
  const norm = (c: UiCounters) =>
    Object.keys(c)
      .sort()
      .map((k) =>
        Object.entries(c[k] ?? {})
          .sort(([x], [y]) => (x < y ? -1 : 1))
          .map(([n, v]) => `${k}.${n}=${v}`)
          .join(","),
      )
      .join(";");
  return norm(a) === norm(b);
};

export default defineScenario({
  name: "ui-send",
  description:
    "Operator UI in Chromium: draw two parcels, see a 400 shown, send; the UI's final counters equal the progress JSON and a recount, and its paged unreachable list equals the API's",
  // The whole local stack runs behind the UI: every runtime path, the manifests and the lockfile.
  covers: [
    "app/**",
    "adapters/**",
    "core/**",
    "contracts/**",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "compose.yaml",
    ".node-version",
  ],
  async run(ctx) {
    const chromiumPath = chromium.executablePath();
    if (!existsSync(chromiumPath)) {
      throw new Error(
        `Playwright Chromium is missing (${chromiumPath}). Run: pnpm exec playwright install chromium`,
      );
    }

    const stack = await startStack(ctx, MODES);
    await ctx.time("seed", async () => {
      await seedResidents(stack.owner, { count: RESIDENTS, seed: RESIDENT_SEED });
      await stack.owner`update channel_settings set max_attempts = 1 where channel = 'email'`;
    });

    const api = await startApi(ctx, stack);
    const providers = {} as Record<Channel, ProviderProc>;
    for (const [i, ch] of CHANNELS.entries()) {
      providers[ch] = await startProvider(ctx, {
        channel: ch,
        mode: MODES[ch],
        seed: ctx.seed * 10 + i,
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
        // Slow enough that the counters visibly climb in the video.
        QUOTA_RATE_PER_SECOND: "80",
        QUOTA_BURST: "10",
        WORKER_CONCURRENCY: "8",
        SEND_TIMEOUT_MS: "800",
        LEASE_MS: "30000",
      });
    }

    // The UI: production build, served by `vite preview` with /api proxied to the API.
    const build = startVite(ctx, "ui-build", ["build"], {});
    const buildCode = await ctx.time("ui-build", () => exited(build));
    ctx.assert("the UI builds (vite build in app/ui)", buildCode === 0, { exitCode: buildCode });
    if (buildCode !== 0) return;
    const uiPort = await ctx.freePort();
    const uiBase = `http://127.0.0.1:${uiPort}`;
    startVite(
      ctx,
      "ui",
      ["preview", "--host", "127.0.0.1", "--port", String(uiPort), "--strictPort"],
      { API_URL: api.base },
    );
    await waitForHttp(`${uiBase}/`, 30_000);

    const videoDir = join(ctx.outDir, "video");
    mkdirSync(videoDir, { recursive: true });
    const browser = await chromium.launch();
    ctx.onCleanup(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      recordVideo: { dir: videoDir, size: { width: 1280, height: 900 } },
    });
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    page.setDefaultTimeout(UI_TIMEOUT_MS);

    // 1. Draw the area with the keyboard: corners typed in EPSG:3812 metres, Enter adds each.
    await page.goto(`${uiBase}/`);
    const editor = page.getByRole("region", { name: "Parcel editor for the affected area" });
    await editor.getByRole("region", { name: /Parcel map/ }).waitFor();
    for (const corners of PARCELS) {
      await editor.getByRole("radio", { name: "Draw a parcel" }).check();
      for (const [east, north] of corners) {
        await editor.getByRole("textbox", { name: "East (m)" }).fill(String(east));
        const n = editor.getByRole("textbox", { name: "North (m)" });
        await n.fill(String(north));
        await n.press("Enter");
      }
      await editor.getByRole("button", { name: "Finish parcel" }).click();
    }
    await page.getByText("2 parcels, 1 area after joining.").waitFor();
    ctx.assert("two adjacent parcels drawn with the keyboard join into one area", true);
    const dotsOnNewAlert = await residentDots(page);
    ctx.assert(
      "the resident map on the new-alert page shows synthetic residents from GET /residents",
      dotsOnNewAlert > 0 && dotsOnNewAlert <= RESIDENTS,
      { dots: dotsOnNewAlert },
    );

    // 2. Without a title the API answers 400; the UI shows the issue from the problem body.
    await page
      .getByRole("textbox", { name: "Message" })
      .fill("Synthetic test message. Shelter in place.");
    const firstTry = page.waitForResponse(
      (r) => r.url().endsWith("/api/alerts") && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Send alert" }).click();
    const rejected = await firstTry;
    const problemText = await page
      .getByRole("alert")
      .filter({ hasText: "message.title" })
      .textContent();
    ctx.assert(
      "a 400 from POST /alerts is shown with its issues (title missing)",
      rejected.status() === 400 && (problemText ?? "").includes("invalid request body"),
      { status: rejected.status(), shown: problemText },
    );
    ctx.artifact("new-alert-400.png", await page.screenshot({ fullPage: true }));

    // 3. Send.
    await page.getByRole("textbox", { name: "Title" }).fill("Gas leak");
    const sent = page.waitForResponse(
      (r) => r.url().endsWith("/api/alerts") && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Send alert" }).click();
    const response = await sent;
    const posted = CreateAlertRequest.safeParse(response.request().postDataJSON());
    const accepted = CreateAlertAccepted.safeParse(await response.json());
    ctx.assert(
      "POST /alerts from the UI is a valid CreateAlertRequest (one MultiPolygon polygon, three channels) and returns 202",
      response.status() === 202 &&
        posted.success &&
        accepted.success &&
        posted.data.area.type === "MultiPolygon" &&
        posted.data.area.coordinates.length === 1 &&
        sameJson([...posted.data.channels].sort(), [...CHANNELS].sort()),
      { status: response.status(), area: posted.success ? posted.data.area : posted.error.issues },
    );
    if (!posted.success || !accepted.success) return;
    const alertId = accepted.data.alertId;
    ctx.artifact("posted-alert.json", JSON.stringify(posted.data, null, 2));
    await page.waitForURL(`**/alerts/${alertId}`);
    await page.locator("table.counters").waitFor();
    const dotsOnAlert = await residentDots(page);
    ctx.assert(
      "the alert page's map shows synthetic residents around the sent area",
      dotsOnAlert > 0 && dotsOnAlert <= RESIDENTS,
      { dots: dotsOnAlert },
    );
    await pause(1_500);
    ctx.artifact("progress-running.png", await page.screenshot({ fullPage: true }));

    // Independent selection: the posted GeoJSON straight into ST_Covers.
    const areaJson = JSON.stringify(posted.data.area);
    const [validity] = await stack.owner<{ valid: boolean }[]>`
      select ST_IsValid(ST_SetSRID(ST_GeomFromGeoJSON(${areaJson}::text), 4326)) as valid`;
    const eligible = await stack.owner<{ id: number; channel: Channel }[]>`
      select r.id, c.ch::text as channel
        from residents r cross join lateral unnest(r.channels) as c(ch)
       where ST_Covers(ST_SetSRID(ST_GeomFromGeoJSON(${areaJson}::text), 4326), r.location)`;
    ctx.assert("the posted union is a valid PostGIS geometry", validity?.valid === true);

    // 4. Settle: as alert-send (fan-out done, nothing queued or sending, receipts flushed).
    const settled = await until(ctx, "settle", SETTLE_TIMEOUT_MS, async () => {
      const p = await readProgress(api.base, alertId);
      if (!p.fanoutDone || p.totals.total !== eligible.length) return false;
      if (p.totals.queued + p.totals.sending > 0) return false;
      const ledgers = await Promise.all(CHANNELS.map((ch) => readLedger(providers[ch].base)));
      if (ledgers.some((l) => l.pendingReceipts > 0)) return false;
      const copies = await receiptCopies(stack.owner);
      return ledgers.every((l) => (copies[l.channel] ?? 0) >= emitted(l));
    });
    ctx.assert("system settles within the timeout", settled, { timeoutMs: SETTLE_TIMEOUT_MS });

    // 5. The UI's counters reach the API's final progress (SSE interval 200 ms).
    const final = await readProgress(api.base, alertId);
    let ui: UiCounters = {};
    const uiCaughtUp = await until(ctx, "ui-counters", UI_TIMEOUT_MS, async () => {
      ui = await readUiCounters(page);
      return sameCounters(ui, asUiCounters(final));
    });
    const rows = await readDeliveries(stack.owner, alertId);
    const recounted: UiCounters = { total: recount(rows) };
    for (const ch of CHANNELS) {
      const r = rows.filter((x) => x.channel === ch);
      if (r.length > 0) recounted[ch] = recount(r);
    }
    ctx.assert(
      "the UI's final counters equal GET /alerts/:id/progress",
      uiCaughtUp && sameCounters(ui, asUiCounters(final)),
      { ui, api: asUiCounters(final) },
    );
    ctx.assert(
      "the UI's final counters equal a recount of the deliveries",
      sameCounters(ui, recounted),
      { ui, recount: recounted },
    );
    ctx.assert(
      "deliveries = the independent PostGIS selection over the posted area",
      rows.length === eligible.length && eligible.length > 0,
      { deliveries: rows.length, eligible: eligible.length },
    );
    const bars = await page.locator("ul.bars progress").evaluateAll((ps) =>
      ps.map((p) => ({
        channel: p.getAttribute("data-channel") ?? "",
        value: Number(p.getAttribute("value")),
        max: Number(p.getAttribute("max")),
      })),
    );
    ctx.assert(
      "each progress bar is full: finished attempts = total",
      bars.length === Object.keys(recounted).length &&
        bars.every((b) => {
          const c = recounted[b.channel];
          return (
            c !== undefined && b.value === c.accepted + c.failed + c.unknown && b.max === c.total
          );
        }),
      bars,
    );
    const status = await page.locator("p.status").getAttribute("data-status");
    const live = await page.locator("[aria-live=polite][aria-atomic=true]").textContent();
    ctx.assert(
      "the status says all attempts finished and the polite live region announced it",
      status === "attempts-done" && (live ?? "").startsWith("All attempts finished."),
      { status, live },
    );

    // 6. The unreachable list, paged in the UI, equals the API's list and the database.
    await page.getByRole("button", { name: "Refresh" }).click();
    await pause(500);
    type Listed = {
      deliveryId: number;
      channel: string;
      attemptState: string;
      outcomeState: string | null;
    };
    const listed: Listed[] = [];
    for (let n = 1; n <= 200; n++) {
      await page.getByText(`Page ${n}`, { exact: true }).waitFor();
      // The rows shown belong to the current cursor and nothing is loading.
      const list = page.locator("section.unreachable-list");
      await until(ctx, `unreachable-page-${n}`, UI_TIMEOUT_MS, async () => {
        const [busy, cursor, loadedFor] = await Promise.all([
          list.getAttribute("aria-busy"),
          list.getAttribute("data-cursor"),
          list.getAttribute("data-loaded-for"),
        ]);
        return busy === "false" && cursor === loadedFor;
      });
      listed.push(
        ...(await page.locator("table.unreachable tbody tr").evaluateAll((trs) =>
          trs.map((tr) => ({
            deliveryId: Number(tr.getAttribute("data-delivery-id")),
            channel: tr.querySelector("[data-field=channel]")?.textContent ?? "",
            attemptState: tr.querySelector("[data-field=attemptState]")?.textContent ?? "",
            outcomeState:
              tr.querySelector("[data-field=outcomeState]")?.getAttribute("data-value") ?? null,
          })),
        )),
      );
      const next = page.getByRole("button", { name: "Next page" });
      if (await next.isDisabled()) break;
      if (n === 2)
        ctx.artifact("unreachable-page-2.png", await page.screenshot({ fullPage: true }));
      await next.click();
    }
    const fromApi = await listUnreachable(api.base, alertId);
    const fromDb = rows.filter(
      (r) =>
        r.attempt_state === "failed" ||
        r.attempt_state === "unknown" ||
        r.outcome_state === "failed",
    );
    const key = (i: Listed) =>
      `${i.deliveryId}:${i.channel}:${i.attemptState}:${i.outcomeState ?? "none"}`;
    const acceptedThenFailed = listed.filter(
      (i) => i.attemptState === "accepted" && i.outcomeState === "failed",
    );
    ctx.assert(
      "the UI's paged unreachable list equals GET /alerts/:id/unreachable and the failed + unknown deliveries + failed receipts, with at least one provider-accepted delivery whose receipt failed",
      fromDb.length > 0 &&
        acceptedThenFailed.length > 0 &&
        sameJson(listed.map(key), fromApi.map(key)) &&
        sameJson(
          listed.map(key),
          fromDb.map((r) =>
            key({
              deliveryId: r.id,
              channel: r.channel,
              attemptState: r.attempt_state,
              outcomeState: r.outcome_state,
            }),
          ),
        ),
      {
        ui: listed.length,
        api: fromApi.length,
        db: fromDb.length,
        acceptedThenFailed: acceptedThenFailed.length,
      },
    );

    // 7. The oracle, as in every scenario that sends.
    const ledgers = await Promise.all(CHANNELS.map((ch) => readLedger(providers[ch].base)));
    assertOracle(ctx, "ui-send", rows, ledgers, settled);
    ctx.assert("no uncaught errors in the page", pageErrors.length === 0, pageErrors);

    await page.locator("table.counters").scrollIntoViewIfNeeded();
    ctx.artifact("progress-final.png", await page.screenshot({ fullPage: true }));
    await context.tracing.stop({ path: join(ctx.outDir, "trace.zip") });
    await context.close();
    const video = readdirSync(videoDir).find((f) => f.endsWith(".webm"));
    if (video) renameSync(join(videoDir, video), join(ctx.outDir, "ui-send.webm"));
    ctx.assert(
      "video and trace recorded",
      video !== undefined && existsSync(join(ctx.outDir, "trace.zip")),
    );

    const summary = {
      seed: ctx.seed,
      residentSeed: RESIDENT_SEED,
      eligibleResidents: new Set(eligible.map((e) => e.id)).size,
      deliveries: rows.length,
      final: asUiCounters(final),
      unreachable: fromDb.length,
      unreachablePages: Math.max(1, Math.ceil(fromDb.length / 25)),
    };
    ctx.artifact("counts.json", JSON.stringify(summary, null, 2));
    ctx.log("counts", summary);
  },
});
