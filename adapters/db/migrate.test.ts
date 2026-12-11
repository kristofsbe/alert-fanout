import { describe, expect, test } from "vite-plus/test";
import { loadMigrations, parseChannelModes } from "./migrate.ts";

test("migrations are numbered 0001.. without gaps and checksummed", async () => {
  const ms = await loadMigrations();
  expect(ms.length).toBeGreaterThan(0);
  ms.forEach((m, i) => {
    expect(m.version).toBe(String(i + 1).padStart(4, "0"));
    expect(m.checksum).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("parseChannelModes", () => {
  test("parses every channel and ignores blanks", () => {
    expect(parseChannelModes("sms=keyed, email=unkeyed,push=keyed,")).toEqual({
      sms: "keyed",
      email: "unkeyed",
      push: "keyed",
    });
    expect(parseChannelModes("")).toEqual({});
  });

  test("refuses unknown channels, modes and malformed entries", () => {
    for (const bad of ["fax=keyed", "sms=maybe", "sms", "sms=keyed=x", "=keyed"]) {
      expect(() => parseChannelModes(bad)).toThrow(/CHANNEL_MODES/);
    }
  });
});
