// Records the showcase in Chromium and writes docs/media/demo.gif and docs/media/demo.mp4:
// draw two parcels with the keyboard, send, watch the counters climb and the unreachable list
// fill. Run by hand (needs Docker, Playwright Chromium and ffmpeg); not part of verify.
//
//   node app/demo/record.ts [--seed N] [--basemap]
//
// Without --basemap the map uses the offline blank style, so the recording needs no network.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Locator } from "@playwright/test";
import { OPENFREEMAP_POSITRON, startShowcase } from "./stack.ts";

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "20261211" },
    basemap: { type: "boolean", default: false },
  },
});

// Recorded at the output width: no scaling, so text stays sharp and the GIF stays small.
const VIEWPORT = { width: 960, height: 640 };
const media = resolve(import.meta.dirname, "../../docs/media");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The parcels ui-send draws, in EPSG:3812 metres: A (4 x 5 km) and B (3 x 3 km) east of it.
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

/** Scrolls the element to the top of the viewport (instant: a smooth scroll bloats the GIF). */
async function scrollTo(target: Locator, settleMs = 900): Promise<void> {
  await target.evaluate((el) => el.scrollIntoView({ behavior: "instant", block: "start" }));
  await pause(settleMs);
}

const say = (line: string) => console.log(`[record] ${line}`);
let stop: (() => Promise<void>) | undefined;
process.once("SIGINT", () => {
  void (stop?.() ?? Promise.resolve()).then(() => process.exit(130));
});
const showcase = await startShowcase({
  residents: 5000,
  seed: Number(values.seed),
  project: "af-demo-record",
  basemap: values.basemap ? OPENFREEMAP_POSITRON : undefined,
  // Slow enough that the counters visibly climb.
  ratePerSecond: 60,
  say,
  onStop: (fn) => (stop = fn),
});

try {
  const videoDir = join(showcase.logDir, "video");
  mkdirSync(videoDir, { recursive: true });
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: VIEWPORT,
    recordVideo: { dir: videoDir, size: VIEWPORT },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);

  await page.goto(`${showcase.uiBase}/`);
  const editor = page.getByRole("region", { name: "Parcel editor for the affected area" });
  await editor.getByRole("region", { name: /Parcel map/ }).waitFor();
  const residentMap = page.locator("section.resident-map:not([data-residents=''])");
  await residentMap.waitFor();
  // Open on the synthetic residents, then go to the drawing tools.
  await scrollTo(residentMap, 2_500);
  await scrollTo(editor.getByRole("radio", { name: "Draw a parcel" }));

  for (const corners of PARCELS) {
    await editor.getByRole("radio", { name: "Draw a parcel" }).check();
    for (const [east, north] of corners) {
      await editor.getByRole("textbox", { name: "East (m)" }).fill(String(east));
      const n = editor.getByRole("textbox", { name: "North (m)" });
      await n.fill(String(north));
      await n.press("Enter");
      await pause(250);
    }
    await editor.getByRole("button", { name: "Finish parcel" }).click();
    await pause(600);
  }
  await page.getByText("2 parcels, 1 area after joining.").waitFor();
  // The joined area over the residents it will reach.
  await scrollTo(residentMap, 2_500);
  await scrollTo(page.locator("p.area-summary"), 1_500);

  await page.getByRole("textbox", { name: "Title" }).fill("Gas leak");
  await page
    .getByRole("textbox", { name: "Message" })
    .fill("Synthetic test message. Shelter in place.");
  await scrollTo(page.getByRole("heading", { name: "Message" }), 700);
  await page.getByRole("button", { name: "Send alert" }).click();

  await page.waitForURL("**/alerts/*");
  await page.locator("table.counters").waitFor();
  await page.locator("p.status[data-status='attempts-done']").waitFor({ timeout: 180_000 });
  await pause(1_000);
  await scrollTo(page.getByRole("heading", { name: "Affected area" }), 2_000);
  await page.getByRole("button", { name: "Refresh" }).click();
  await scrollTo(page.locator("section.unreachable-list"), 2_500);

  await context.close();
  await browser.close();
  const webm = readdirSync(videoDir).find((f) => f.endsWith(".webm"));
  if (webm === undefined) throw new Error("no video recorded");
  const input = join(videoDir, webm);

  mkdirSync(media, { recursive: true });
  const gif = join(media, "demo.gif");
  const mp4 = join(media, "demo.mp4");
  const ffmpeg = (args: string[]) =>
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: "inherit" });
  ffmpeg([
    "-i",
    input,
    "-vf",
    // 10 fps, repeated frames dropped (variable frame delay), one palette for the whole clip.
    "fps=10,mpdecimate=hi=1536:lo=512:frac=0.2,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
    "-fps_mode",
    "vfr",
    gif,
  ]);
  ffmpeg([
    "-i",
    input,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-crf",
    "28",
    "-movflags",
    "+faststart",
    "-an",
    mp4,
  ]);
  const mb = (p: string) => `${(statSync(p).size / 1e6).toFixed(2)} MB`;
  say(`${gif}: ${mb(gif)}`);
  say(`${mp4}: ${mb(mp4)}`);
} finally {
  await showcase.stop();
}
