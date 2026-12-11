// Local showcase: `node app/demo/main.ts [--residents N] [--seed N] [--blank]`.
// Starts the whole system on this machine (Docker for Postgres, RabbitMQ and Valkey), seeds
// synthetic residents around the town the UI opens on, prints the UI URL and runs until Ctrl-C,
// then stops every child process by PID and removes the Compose project with its volumes.
// The map uses OpenFreeMap's basemap (needs internet in the browser); --blank keeps the offline
// style. Logs go to a temporary directory, printed at start.
import { parseArgs } from "node:util";
import { OPENFREEMAP_POSITRON, startShowcase } from "./stack.ts";

const { values } = parseArgs({
  options: {
    residents: { type: "string", default: "5000" },
    seed: { type: "string", default: "20261211" },
    blank: { type: "boolean", default: false },
  },
});
const residents = Number(values.residents);
const seed = Number(values.seed);
if (!Number.isInteger(residents) || residents < 1 || residents > 1_000_000) {
  console.error("--residents must be an integer from 1 to 1000000");
  process.exit(2);
}
if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 31) {
  console.error("--seed must be a non-negative integer");
  process.exit(2);
}

const say = (line: string) => console.log(`[demo] ${line}`);
let stopRequested = false;
let stop: (() => Promise<void>) | undefined;

async function shutdown(code: number): Promise<never> {
  if (stop) {
    say("stopping: child processes, then docker compose down -v");
    await stop();
  }
  say("stopped");
  process.exit(code);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (stopRequested) return;
    stopRequested = true;
    void shutdown(0);
  });
}

try {
  const showcase = await startShowcase({
    residents,
    seed,
    project: "af-demo",
    basemap: values.blank ? undefined : OPENFREEMAP_POSITRON,
    ratePerSecond: 100,
    say,
    onStop: (fn) => (stop = fn),
  });
  say(`API: ${showcase.apiBase}`);
  say(`UI:  ${showcase.uiBase}/`);
  say("Draw parcels on the map, write a message, send. Ctrl-C stops everything.");
} catch (e) {
  console.error(`[demo] failed: ${e instanceof Error ? e.message : String(e)}`);
  await shutdown(1);
}
