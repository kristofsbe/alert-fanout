import { describe, expect, test } from "vite-plus/test";
import {
  AlertDetail,
  RESIDENTS_LIMIT_MAX,
  ResidentsPage,
  ResidentsQuery,
} from "./alerts.ts";

describe("GET /residents query", () => {
  test("bbox is west,south,east,north in degrees; limit defaults to the cap", () => {
    expect(ResidentsQuery.parse({ bbox: "4.4,50.98,4.55,51.08" })).toEqual({
      bbox: { west: 4.4, south: 50.98, east: 4.55, north: 51.08 },
      limit: RESIDENTS_LIMIT_MAX,
    });
    expect(ResidentsQuery.parse({ bbox: " -1.5, -2 ,3,4 ", limit: "10" })).toEqual({
      bbox: { west: -1.5, south: -2, east: 3, north: 4 },
      limit: 10,
    });
  });

  test.each([
    ["missing", {}],
    ["empty", { bbox: "" }],
    ["three numbers", { bbox: "1,2,3" }],
    ["five numbers", { bbox: "1,2,3,4,5" }],
    ["an empty part", { bbox: "1,,3,4" }],
    ["not a number", { bbox: "1,2,east,4" }],
    ["Infinity", { bbox: "1,2,Infinity,4" }],
    ["hex", { bbox: "0x1,2,3,4" }],
    ["longitude out of range", { bbox: "-181,2,3,4" }],
    ["latitude out of range", { bbox: "1,-91,3,4" }],
    ["west not less than east", { bbox: "3,2,3,4" }],
    ["south above north", { bbox: "1,5,3,4" }],
  ])("a bad bbox (%s) is refused", (_, query) => {
    expect(ResidentsQuery.safeParse(query).success).toBe(false);
  });

  test.each(["0", "-1", "1.5", String(RESIDENTS_LIMIT_MAX + 1), "many"])(
    "limit %s is refused",
    (limit) => {
      expect(ResidentsQuery.safeParse({ bbox: "1,2,3,4", limit }).success).toBe(false);
    },
  );
});

describe("response bodies", () => {
  test("a resident dot is id, lon, lat and at least one channel", () => {
    const item = { id: 1, lon: 4.5, lat: 51, channels: ["sms", "push"] };
    expect(ResidentsPage.parse({ items: [item], truncated: false }).items).toEqual([item]);
    expect(
      ResidentsPage.safeParse({ items: [{ ...item, channels: [] }], truncated: false }).success,
    ).toBe(false);
    expect(
      ResidentsPage.safeParse({ items: [{ ...item, address: "x" }], truncated: false }).success,
    ).toBe(false);
  });

  test("an alert's detail carries its area as a MultiPolygon", () => {
    const ring = [
      [4, 51],
      [4.1, 51],
      [4.1, 51.1],
      [4, 51],
    ];
    const id = "01900000-0000-7000-8000-000000000001";
    expect(
      AlertDetail.safeParse({ alertId: id, area: { type: "MultiPolygon", coordinates: [[ring]] } })
        .success,
    ).toBe(true);
    expect(
      AlertDetail.safeParse({ alertId: id, area: { type: "Polygon", coordinates: [ring] } })
        .success,
    ).toBe(false);
  });
});
