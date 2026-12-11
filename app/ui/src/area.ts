// The alert area from the parcels drawn in the editor: their union as one GeoJSON MultiPolygon
// (WGS84 lon/lat, RFC 7946 ring orientation). Pure; no imports, so it runs in the browser, in
// Node tests and in the proof runner alike.
//
// Input contract (what parcel-editor guarantees for its own value): parcels do not overlap, and
// every stretch of boundary two parcels share is the same edge, with bit-identical coordinates, in
// both rings. Then the union is exact without any geometry tolerance: an edge used by two parcels
// (in opposite directions, both rings counter-clockwise) is interior and drops out; the edges left
// over are the union's boundary. That boundary is traced into rings, counter-clockwise rings become
// polygons and clockwise rings become their holes.

export type Position = readonly [lon: number, lat: number];
export type Ring = readonly Position[];
export type PolygonCoordinates = readonly Ring[];

/** The shape of parcel-editor's value, reduced to what the union reads. */
export type ParcelCollection = {
  readonly features: readonly {
    readonly geometry: { readonly type: "Polygon"; readonly coordinates: PolygonCoordinates };
  }[];
};

export type AreaMultiPolygon = {
  type: "MultiPolygon";
  coordinates: [number, number][][][];
};

const key = (p: Position) => `${p[0]},${p[1]}`;

/**
 * Twice the signed area (positive: counter-clockwise) of a ring without its closing position.
 * Relative to the first vertex, so nearby lon/lat values do not cancel out precision.
 */
export function signedArea2(ring: Ring): number {
  const o = ring[0];
  if (o === undefined) return 0;
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i] as Position;
    const b = ring[(i + 1) % ring.length] as Position;
    s += (a[0] - o[0]) * (b[1] - o[1]) - (b[0] - o[0]) * (a[1] - o[1]);
  }
  return s;
}

/** Drops the closing position and consecutive duplicates. */
function openRing(ring: Ring): Position[] {
  const out: Position[] = [];
  for (const p of ring) {
    const last = out.at(-1);
    if (last === undefined || key(last) !== key(p)) out.push(p);
  }
  const first = out[0];
  const last = out.at(-1);
  if (out.length > 1 && first !== undefined && last !== undefined && key(first) === key(last)) {
    out.pop();
  }
  return out;
}

const closed = (ring: Position[]): [number, number][] =>
  [...ring, ring[0] as Position].map((p) => [p[0], p[1]]);

/** Angle of the vector a→b in [0, 2π). */
function angle(a: Position, b: Position): number {
  const t = Math.atan2(b[1] - a[1], b[0] - a[0]);
  return t < 0 ? t + 2 * Math.PI : t;
}

/** Point strictly inside, on the boundary, or outside a ring (ray casting; exact for vertices). */
function locate(p: Position, ring: Ring): "inside" | "boundary" | "outside" {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i] as Position;
    const b = ring[j] as Position;
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    const within =
      Math.min(a[0], b[0]) <= p[0] &&
      p[0] <= Math.max(a[0], b[0]) &&
      Math.min(a[1], b[1]) <= p[1] &&
      p[1] <= Math.max(a[1], b[1]);
    if (cross === 0 && within) return "boundary";
    if (a[1] > p[1] !== b[1] > p[1]) {
      const x = a[0] + ((p[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      if (p[0] < x) inside = !inside;
    }
  }
  return inside ? "inside" : "outside";
}

/**
 * Union of the parcels as a MultiPolygon, or undefined when there are no parcels. Each polygon is
 * an edge-connected group of parcels; groups that only touch at a corner stay separate polygons.
 */
export function unionArea(parcels: ParcelCollection): AreaMultiPolygon | undefined {
  // 1. Every ring as directed edges, outer rings counter-clockwise and holes clockwise.
  const edges = new Map<string, { from: Position; to: Position; count: number }>();
  const addEdge = (from: Position, to: Position) => {
    const k = `${key(from)}>${key(to)}`;
    const e = edges.get(k);
    if (e) e.count += 1;
    else edges.set(k, { from, to, count: 1 });
  };
  for (const f of parcels.features) {
    f.geometry.coordinates.forEach((raw, i) => {
      const ring = openRing(raw);
      if (ring.length < 3) return;
      const ccw = signedArea2(ring) > 0;
      const oriented = ccw === (i === 0) ? ring : [...ring].reverse();
      for (let j = 0; j < oriented.length; j++) {
        addEdge(oriented[j] as Position, oriented[(j + 1) % oriented.length] as Position);
      }
    });
  }

  // 2. A shared edge appears once in each direction: interior, both copies drop out.
  const vertex = new Map<string, Position>();
  const outgoing = new Map<string, Position[]>();
  for (const e of edges.values()) {
    const reverse = edges.get(`${key(e.to)}>${key(e.from)}`);
    const left = e.count - Math.min(e.count, reverse?.count ?? 0);
    for (let n = 0; n < left; n++) {
      vertex.set(key(e.from), e.from);
      const list = outgoing.get(key(e.from)) ?? [];
      list.push(e.to);
      outgoing.set(key(e.from), list);
    }
  }

  // 3. Trace the boundary. At a vertex with several ways out (pieces touching at a corner), take
  // the first edge clockwise from the way back, so the area stays on the left. A traced loop that
  // still passes a vertex twice (a hole touching the outline at one point) is cut there into
  // simple rings: a valid ring passes each vertex once.
  const rings: Position[][] = [];
  let remaining = [...outgoing.values()].reduce((n, l) => n + l.length, 0);
  for (const [startKey, list] of outgoing) {
    while (list.length > 0) {
      const start = vertex.get(startKey) as Position;
      const loop: Position[] = [start];
      let prev = start;
      let cur = list.shift() as Position;
      remaining -= 1;
      while (key(cur) !== startKey) {
        if (remaining < 0) throw new Error("unionArea: the boundary does not close");
        loop.push(cur);
        const outs = outgoing.get(key(cur)) ?? [];
        if (outs.length === 0) throw new Error("unionArea: the boundary does not close");
        const back = angle(cur, prev);
        let best = 0;
        let bestTurn = Infinity;
        outs.forEach((o, i) => {
          // Clockwise angle from the way back to the candidate, in (0, 2π].
          let turn = back - angle(cur, o);
          if (turn <= 0) turn += 2 * Math.PI;
          if (turn < bestTurn) {
            bestTurn = turn;
            best = i;
          }
        });
        prev = cur;
        cur = outs.splice(best, 1)[0] as Position;
        remaining -= 1;
      }
      rings.push(...simpleRings(loop));
    }
  }

  // 4. Counter-clockwise rings are polygons; each clockwise ring is a hole of the smallest
  // polygon that contains it.
  const outers = rings.filter((r) => signedArea2(r) > 0);
  const holes = rings.filter((r) => signedArea2(r) < 0);
  if (outers.length === 0) return undefined;
  const polygons = outers.map((outer) => ({
    outer,
    area: signedArea2(outer),
    holes: [] as Ring[],
  }));
  for (const hole of holes) {
    const owner = polygons
      .filter((p) => {
        const where = hole.map((v) => locate(v, p.outer));
        return !where.includes("outside") && where.includes("inside");
      })
      .sort((a, b) => a.area - b.area)[0];
    if (owner === undefined) throw new Error("unionArea: a hole outside every polygon");
    owner.holes.push(hole);
  }
  return {
    type: "MultiPolygon",
    coordinates: polygons.map((p) => [closed(p.outer), ...p.holes.map((h) => closed([...h]))]),
  };
}

/** Cuts a closed loop (without the closing position) at repeated vertices into simple rings. */
function simpleRings(loop: Position[]): Position[][] {
  const out: Position[][] = [];
  const stack: Position[] = [];
  const at = new Map<string, number>();
  for (const p of loop) {
    const i = at.get(key(p));
    if (i !== undefined) {
      const cut = stack.splice(i + 1);
      for (const q of cut) at.delete(key(q));
      if (cut.length >= 2) out.push([p, ...cut]);
      continue;
    }
    at.set(key(p), stack.length);
    stack.push(p);
  }
  if (stack.length >= 3) out.push(stack);
  return out;
}
