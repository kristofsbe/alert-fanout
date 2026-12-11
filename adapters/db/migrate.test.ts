import { expect, test } from "vite-plus/test";
import { loadMigrations } from "./migrate.ts";

test("migrations are numbered 0001.. without gaps and checksummed", async () => {
  const ms = await loadMigrations();
  expect(ms.length).toBeGreaterThan(0);
  ms.forEach((m, i) => {
    expect(m.version).toBe(String(i + 1).padStart(4, "0"));
    expect(m.checksum).toMatch(/^[0-9a-f]{64}$/);
  });
});
