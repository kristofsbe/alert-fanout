import fc from "fast-check";
import { describe, expect, test } from "vite-plus/test";
import { AreaGeometry, CreateAlertRequest } from "../../../contracts/alerts.ts";
import { signedArea2, unionArea, type ParcelCollection, type Position, type Ring } from "./area.ts";

// Parcels on a lattice near the seeded town. Coordinates are rounded to 9 decimals, as the editor
// reports them, so a lattice point shared by two parcels has bit-identical coordinates in both.
const LON0 = 4.4;
const LAT0 = 51.0;
const STEP = 0.0013;
const at = (x: number, y: number): Position => [
  Number((LON0 + x * STEP).toFixed(9)),
  Number((LAT0 + y * STEP).toFixed(9)),
];

type Parcel = Position[];
const collection = (parcels: Parcel[]): ParcelCollection => ({
  features: parcels.map((ring) => ({
    geometry: { type: "Polygon", coordinates: [[...ring, ring[0] as Position]] },
  })),
});
/** Cells x0..x1, y0..y1 as one parcel, with every lattice point on its sides (conforming). */
function rect(x0: number, y0: number, x1: number, y1: number): Parcel {
  const ring: Parcel = [];
  for (let x = x0; x < x1; x++) ring.push(at(x, y0));
  for (let y = y0; y < y1; y++) ring.push(at(x1, y));
  for (let x = x1; x > x0; x--) ring.push(at(x, y1));
  for (let y = y1; y > y0; y--) ring.push(at(x0, y));
  return ring;
}
const square = (x: number, y: number) => rect(x, y, x + 1, y + 1);

const k = (p: Position) => `${p[0]},${p[1]}`;
const open = (r: Ring) => r.slice(0, -1);

/** Exact for lattice points: a vertex, a point on an axis-aligned edge, or strictly in/out. */
function locate(p: Position, ring: Ring): "inside" | "boundary" | "outside" {
  let inside = false;
  const pts = open(ring);
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i] as Position;
    const b = pts[j] as Position;
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    const within =
      Math.min(a[0], b[0]) <= p[0] &&
      p[0] <= Math.max(a[0], b[0]) &&
      Math.min(a[1], b[1]) <= p[1] &&
      p[1] <= Math.max(a[1], b[1]);
    if (k(a) === k(p) || (cross === 0 && within)) return "boundary";
    if (a[1] > p[1] !== b[1] > p[1]) {
      const x = a[0] + ((p[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      if (p[0] < x) inside = !inside;
    }
  }
  return inside ? "inside" : "outside";
}

/** Covered by the MultiPolygon (border included, as ST_Covers). */
function covers(area: { coordinates: Ring[][] }, p: Position): boolean {
  return area.coordinates.some(([outer, ...holes]) => {
    if (outer === undefined || locate(p, outer) === "outside") return false;
    return holes.every((h) => locate(p, h) !== "inside");
  });
}

/** Groups of parcels connected through a shared edge. */
function edgeComponents(parcels: Parcel[]): number {
  const parent = parcels.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i] ?? i)));
  const owner = new Map<string, number>();
  parcels.forEach((ring, i) => {
    ring.forEach((a, j) => {
      const b = ring[(j + 1) % ring.length] as Position;
      const e = [k(a), k(b)].sort().join("|");
      const o = owner.get(e);
      if (o === undefined) owner.set(e, i);
      else parent[find(o)] = find(i);
    });
  });
  return new Set(parcels.map((_, i) => find(i))).size;
}

/**
 * A random town block: each cell of a w x h lattice is empty, a full square (sometimes joined
 * with the next cell in its row into one parcel), one triangle, or two triangles (two parcels
 * sharing the diagonal).
 */
const parcelsArb = fc
  .record({
    w: fc.integer({ min: 1, max: 6 }),
    h: fc.integer({ min: 1, max: 6 }),
  })
  .chain(({ w, h }) =>
    fc
      .array(
        fc.record({
          kind: fc.constantFrom("empty", "full", "full", "tri", "split"),
          slash: fc.boolean(),
          half: fc.boolean(),
          join: fc.boolean(),
        }),
        { minLength: w * h, maxLength: w * h },
      )
      .map((cells) => ({ w, h, cells })),
  )
  .map(({ w, h, cells }) => {
    const parcels: Parcel[] = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const c = cells[y * w + x];
        if (c === undefined) continue;
        if (c.kind === "full") {
          // Join a run of full cells marked `join` into one wider parcel.
          let x1 = x + 1;
          while (x1 < w && cells[y * w + x1 - 1]?.join && cells[y * w + x1]?.kind === "full") x1++;
          parcels.push(rect(x, y, x1, y + 1));
          x = x1 - 1;
          continue;
        }
        if (c.kind === "empty") continue;
        const [sw, se, ne, nw] = [at(x, y), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1)];
        // "/" diagonal sw-ne; "\" diagonal se-nw. Triangles counter-clockwise.
        const a: Parcel = c.slash ? [sw, se, ne] : [sw, se, nw];
        const b: Parcel = c.slash ? [sw, ne, nw] : [se, ne, nw];
        if (c.kind === "split") parcels.push(a, b);
        else parcels.push(c.half ? a : b);
      }
    }
    return parcels;
  })
  .filter((p) => p.length > 0);

const parcelArea = (parcels: Parcel[]) =>
  parcels.reduce((s, r) => s + Math.abs(signedArea2(r)), 0) / 2;

describe("unionArea", () => {
  test("no parcels: no area", () => {
    expect(unionArea({ features: [] })).toBeUndefined();
  });

  test("one parcel: its own ring", () => {
    const area = unionArea(collection([square(0, 0)]));
    expect(area?.coordinates).toEqual([[[...square(0, 0), at(0, 0)]]]);
  });

  test("two parcels sharing an edge: one polygon without the shared edge", () => {
    const area = unionArea(collection([square(0, 0), square(1, 0)]));
    expect(area?.coordinates).toHaveLength(1);
    const ring = area?.coordinates[0]?.[0] ?? [];
    expect(ring).toHaveLength(7); // 6 corners (2 on the old shared edge's ends) + closing
    expect(signedArea2(open(ring as Ring))).toBeGreaterThan(0);
  });

  test("parcels touching only at a corner stay two polygons", () => {
    const area = unionArea(collection([square(0, 0), square(1, 1)]));
    expect(area?.coordinates).toHaveLength(2);
    expect(AreaGeometry.safeParse(area).success).toBe(true);
  });

  test("a ring of parcels around a gap: one polygon with a clockwise hole", () => {
    const ring = [0, 1, 2].flatMap((x) => [0, 1, 2].map((y) => [x, y] as const));
    const parcels = ring.filter(([x, y]) => !(x === 1 && y === 1)).map(([x, y]) => square(x, y));
    const area = unionArea(collection(parcels));
    expect(area?.coordinates).toHaveLength(1);
    const [outer, hole] = area?.coordinates[0] ?? [];
    expect(signedArea2(open(outer as Ring))).toBeGreaterThan(0);
    expect(signedArea2(open(hole as Ring))).toBeLessThan(0);
    expect(covers(area as { coordinates: Ring[][] }, at(1.5, 1.5))).toBe(false);
  });

  test("a hole touching the outline at one point is a separate ring, not a self-touching ring", () => {
    // 3 x 3 block, centre empty, top-middle cell only its lower-left triangle: the gap in the
    // middle meets the outside at lattice point (2, 2) only.
    const parcels = [
      ...[
        [0, 0],
        [1, 0],
        [2, 0],
        [0, 1],
        [2, 1],
        [0, 2],
        [2, 2],
      ].map(([x, y]) => square(x ?? 0, y ?? 0)),
      [at(1, 2), at(2, 2), at(1, 3)],
    ];
    const area = unionArea(collection(parcels));
    expect(area?.coordinates).toHaveLength(1);
    const rings = area?.coordinates[0] ?? [];
    expect(rings).toHaveLength(2);
    for (const r of rings) {
      const keys = open(r as Ring).map((p) => k(p as Position));
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  test("property: valid AreaGeometry that covers every parcel vertex, with the parcels' area", () => {
    fc.assert(
      fc.property(parcelsArb, (parcels) => {
        const area = unionArea(collection(parcels));
        expect(area).toBeDefined();
        if (area === undefined) return;
        // The contract the API parses, also inside a full request.
        expect(AreaGeometry.safeParse(area).success).toBe(true);
        expect(
          CreateAlertRequest.safeParse({
            area,
            message: { title: "t", body: "b" },
            channels: ["sms"],
          }).success,
        ).toBe(true);
        // Every vertex of every parcel is covered (border included).
        for (const p of parcels.flat()) expect(covers(area, p)).toBe(true);
        // Simple rings: outers counter-clockwise, holes clockwise, no vertex twice.
        let area2 = 0;
        for (const [outer, ...holes] of area.coordinates) {
          expect(signedArea2(open(outer as Ring))).toBeGreaterThan(0);
          area2 += signedArea2(open(outer as Ring));
          for (const h of holes) {
            expect(signedArea2(open(h))).toBeLessThan(0);
            area2 += signedArea2(open(h));
          }
          for (const r of [outer as Ring, ...holes]) {
            const keys = open(r).map(k);
            expect(new Set(keys).size).toBe(keys.length);
          }
        }
        // Same area as the parcels together (they do not overlap), and one polygon per group
        // of parcels connected through shared edges.
        expect(area2 / 2).toBeCloseTo(parcelArea(parcels), 10);
        expect(area.coordinates).toHaveLength(edgeComponents(parcels));
      }),
      { numRuns: 500 },
    );
  });
});
