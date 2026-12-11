import { describe, expect, test } from "vite-plus/test";
import { DEFAULT_BBOX, generateResidents } from "./seed.ts";

describe("synthetic residents", () => {
  test("same seed, same rows; another seed, other rows", () => {
    const a = [...generateResidents(1000, 42)];
    expect([...generateResidents(1000, 42)]).toEqual(a);
    expect([...generateResidents(1000, 43)]).not.toEqual(a);
  });

  test("only synthetic contact data, inside the bbox, with at least one channel", () => {
    const ids = new Set<number>();
    for (const r of generateResidents(5000, 7)) {
      ids.add(r.id);
      expect(r.address).toMatch(/^Street \d+ nr \d+$/);
      expect(r.email).toMatch(/^resident-\d+@example\.test$/);
      expect(r.phone).toMatch(/^\+999\d{9}$/);
      expect(r.channels.length).toBeGreaterThan(0);
      expect(r.pushToken !== null).toBe(r.channels.includes("push"));
      expect(r.lon).toBeGreaterThanOrEqual(DEFAULT_BBOX.minLon);
      expect(r.lon).toBeLessThanOrEqual(DEFAULT_BBOX.maxLon);
      expect(r.lat).toBeGreaterThanOrEqual(DEFAULT_BBOX.minLat);
      expect(r.lat).toBeLessThanOrEqual(DEFAULT_BBOX.maxLat);
    }
    expect(ids.size).toBe(5000);
  });

  test("channel preferences are mixed", () => {
    const counts = { sms: 0, email: 0, push: 0, multi: 0 };
    for (const r of generateResidents(10_000, 1)) {
      for (const c of r.channels) counts[c]++;
      if (r.channels.length > 1) counts.multi++;
    }
    for (const n of Object.values(counts)) expect(n).toBeGreaterThan(2000);
  });
});
