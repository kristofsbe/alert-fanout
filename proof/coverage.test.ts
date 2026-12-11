// The scenarios that run the whole stack must be selected by `proof --changed` for any change to
// a runtime path, a manifest or the lockfile.
import { matchesGlob } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { Scenario } from "./lib/scenario.ts";

const FULL_STACK = ["alert-send", "ui-send", "bench-local"];
const PATHS = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "compose.yaml",
  ".node-version",
  "contracts/alerts.ts",
  "contracts/fake-provider.ts",
  "app/worker/main.ts",
  "app/worker/batch.ts",
  "app/runtime.ts",
  "app/config.ts",
  "app/api/app.ts",
  "app/ui/package.json",
  "app/ui/src/routes/alerts.$alertId.tsx",
  "adapters/db/repo.ts",
  "adapters/db/migrations/0002_schema.sql",
  "adapters/broker/consumer.ts",
  "core/attempt.ts",
];

describe("proof coverage", () => {
  it.each(FULL_STACK)("%s covers every runtime path, manifest and the lockfile", async (name) => {
    const mod = (await import(`./scenarios/${name}.ts`)) as { default: Scenario };
    const missing = PATHS.filter((f) => !mod.default.covers.some((g) => matchesGlob(f, g)));
    expect(missing).toEqual([]);
  });
});
