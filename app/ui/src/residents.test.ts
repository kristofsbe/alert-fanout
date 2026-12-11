import fc from "fast-check";
import { describe, expect, test } from "vite-plus/test";
import { ResidentsQuery } from "../../../contracts/alerts.ts";
import { areaBounds, bboxParam, residentFeatures } from "./residents.ts";

describe("bboxParam", () => {
  test("formats map bounds as west,south,east,north with 6 decimals", () => {
    expect(bboxParam({ west: 4.41234567, south: 51, east: 4.5, north: 51.0999999 })).toBe(
      "4.412346,51,4.5,51.1",
    );
  });

  test("clamps a view past the poles and the antimeridian edges", () => {
    expect(bboxParam({ west: -200, south: -95, east: 10, north: 95 })).toBe("-180,-90,10,90");
  });

  test("an empty or wrapped view gives no query", () => {
    expect(bboxParam({ west: 170, south: 0, east: -170, north: 1 })).toBeUndefined();
    expect(bboxParam({ west: 1, south: 2, east: 1, north: 3 })).toBeUndefined();
  });

  test("every value it returns is a bbox the API accepts", () => {
    const deg = fc.double({ min: -400, max: 400, noNaN: true });
    fc.assert(
      fc.property(deg, deg, deg, deg, (west, south, east, north) => {
        const q = bboxParam({ west, south, east, north });
        if (q !== undefined) expect(ResidentsQuery.safeParse({ bbox: q }).success).toBe(true);
      }),
    );
  });
});

test("resident features carry the id and lon/lat in GeoJSON order", () => {
  expect(residentFeatures([{ id: 7, lon: 4.5, lat: 51, channels: ["sms", "push"] }])).toEqual({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        id: 7,
        properties: { channels: "sms,push" },
        geometry: { type: "Point", coordinates: [4.5, 51] },
      },
    ],
  });
});

test("areaBounds spans the outer rings of every polygon", () => {
  const square = (x: number, y: number): [number, number][] => [
    [x, y],
    [x + 1, y],
    [x + 1, y + 1],
    [x, y],
  ];
  expect(
    areaBounds({ type: "MultiPolygon", coordinates: [[square(0, 0)], [square(3, -2)]] }),
  ).toEqual([
    [0, -2],
    [4, 1],
  ]);
  expect(areaBounds(undefined)).toBeUndefined();
});
