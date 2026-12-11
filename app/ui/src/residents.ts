// Pure helpers for the resident map: the bbox query value and the GeoJSON the map draws. No
// imports from the map library, so they run in Node tests too.
import type { ResidentsPage } from "../../../contracts/alerts.ts";
import type { AreaMultiPolygon } from "./area.ts";

export type Bounds = { west: number; south: number; east: number; north: number };

export type PointFeature = {
  type: "Feature";
  id: number;
  properties: { channels: string };
  geometry: { type: "Point"; coordinates: [number, number] };
};
export type AreaFeature = {
  type: "Feature";
  properties: Record<string, never>;
  geometry: AreaMultiPolygon;
};
export type FeatureCollection<F> = { type: "FeatureCollection"; features: F[] };

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const fixed = (v: number) => String(Math.round(v * 1e6) / 1e6);

/**
 * The `bbox` query value for map bounds: clamped to valid lon/lat, 6 decimals, or undefined when
 * the view is empty or wraps the antimeridian (the API takes west < east only).
 */
export function bboxParam(b: Bounds): string | undefined {
  const west = clamp(b.west, -180, 180);
  const east = clamp(b.east, -180, 180);
  const south = clamp(b.south, -90, 90);
  const north = clamp(b.north, -90, 90);
  const parts = [west, south, east, north].map(fixed);
  const [w, s, e, n] = parts.map(Number) as [number, number, number, number];
  if (!(w < e && s < n)) return undefined;
  return parts.join(",");
}

export function residentFeatures(items: ResidentsPage["items"]): FeatureCollection<PointFeature> {
  return {
    type: "FeatureCollection",
    features: items.map((r) => ({
      type: "Feature",
      id: r.id,
      properties: { channels: r.channels.join(",") },
      geometry: { type: "Point", coordinates: [r.lon, r.lat] },
    })),
  };
}

export function areaFeatures(area: AreaMultiPolygon | undefined): FeatureCollection<AreaFeature> {
  return {
    type: "FeatureCollection",
    features: area === undefined ? [] : [{ type: "Feature", properties: {}, geometry: area }],
  };
}

/** [[west, south], [east, north]] of the area's outer rings, or undefined when there is none. */
export function areaBounds(
  area: AreaMultiPolygon | undefined,
): [[number, number], [number, number]] | undefined {
  const points = (area?.coordinates ?? []).flatMap((polygon) => polygon[0] ?? []);
  if (points.length === 0) return undefined;
  const lons = points.map((p) => p[0]);
  const lats = points.map((p) => p[1]);
  return [
    [Math.min(...lons), Math.min(...lats)],
    [Math.max(...lons), Math.max(...lats)],
  ];
}
