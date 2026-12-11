// The map queries against the real PostGIS image, run as af_app (what the API uses): residents in
// a bbox and an alert's stored area.
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { alertArea, createAlert, residentsInBbox } from "./repo.ts";
import { DEFAULT_BBOX, generateResidents, seedResidents } from "./seed.ts";
import { startPostgres, type TestDb, type TestPostgres } from "./testing.ts";

const COUNT = 3000;
const SEED = 7;

let pg: TestPostgres;
let db: TestDb;
beforeAll(async () => {
  pg = await startPostgres();
  db = await pg.freshDb();
  await seedResidents(db.owner, { count: COUNT, seed: SEED });
});
afterAll(async () => {
  await db?.end();
  await pg?.stop();
});

const all = [...generateResidents(COUNT, SEED)];

describe("residentsInBbox", () => {
  test("returns exactly the residents inside the bbox, border included, by id", async () => {
    const bbox = { west: 4.43, south: 51.0, east: 4.5, north: 51.05 };
    const expected = all
      .filter(
        (r) =>
          r.lon >= bbox.west && r.lon <= bbox.east && r.lat >= bbox.south && r.lat <= bbox.north,
      )
      .map((r) => ({ id: r.id, lon: r.lon, lat: r.lat, channels: r.channels }));
    expect(expected.length).toBeGreaterThan(100);
    expect(expected.length).toBeLessThan(COUNT);
    expect(await residentsInBbox(db.app, bbox, COUNT)).toEqual(expected);
  });

  test("a resident exactly on the bbox edge is inside", async () => {
    const r = all[42];
    if (r === undefined) throw new Error("no resident 43");
    const got = await residentsInBbox(
      db.app,
      { west: r.lon, south: r.lat, east: r.lon + 0.001, north: r.lat + 0.001 },
      10,
    );
    expect(got.map((g) => g.id)).toContain(r.id);
  });

  test("the limit keeps the lowest ids; a bbox away from the town is empty", async () => {
    const town = {
      west: DEFAULT_BBOX.minLon,
      south: DEFAULT_BBOX.minLat,
      east: DEFAULT_BBOX.maxLon,
      north: DEFAULT_BBOX.maxLat,
    };
    const got = await residentsInBbox(db.app, town, 25);
    expect(got.map((g) => g.id)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(await residentsInBbox(db.app, { west: 0, south: 0, east: 1, north: 1 }, 10)).toEqual(
      [],
    );
  });
});

describe("alertArea", () => {
  test("returns the stored area as a MultiPolygon; undefined for an unknown alert", async () => {
    const ring: [number, number][] = [
      [4.44, 51.01],
      [4.46, 51.01],
      [4.46, 51.03],
      [4.44, 51.03],
      [4.44, 51.01],
    ];
    const alertId = await createAlert(db.app, {
      area: { type: "Polygon", coordinates: [ring] },
      message: { title: "Test", body: "Synthetic test message." },
      channels: ["sms"],
    });
    expect(await alertArea(db.app, alertId)).toEqual({
      type: "MultiPolygon",
      coordinates: [[ring]],
    });
    expect(await alertArea(db.app, "01900000-0000-7000-8000-000000000009")).toBeUndefined();
  });
});
