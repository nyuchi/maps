import { zoomBase, hilbertIndex } from "./pmtiles";

/**
 * Which tiles an extract keeps: every tile, at every zoom up to maxZoom, whose
 * area overlaps one of the region polygons, and optionally the whole world at
 * the lowest zooms. The answer is a sorted list of
 * half-open tile-id intervals, small enough to hold in memory: the descendants
 * of a tile form one contiguous run of ids at each deeper zoom (a property of
 * the Hilbert order PMTiles uses), so a tile wholly inside a polygon adds one
 * interval per zoom and only the tiles on a polygon's edge are split further.
 */

/** A polygon ring as [lon, lat] pairs; the first and last point may repeat. */
export type Ring = Array<[number, number]>;

/** Half-open [start, end) id intervals, flattened: [s0, e0, s1, e1, ...]. */
export type Intervals = Float64Array;

const mercX = (lon: number): number => (lon + 180) / 360;
function mercY(lat: number): number {
  const clamped = Math.max(-85.0511287798, Math.min(85.0511287798, lat));
  const r = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
}

/** Segment-rectangle test: does the segment pass through the open interior? */
function crossesInterior(
  e: Float64Array,
  i: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  const ax = e[i]!;
  const ay = e[i + 1]!;
  const dx = e[i + 2]! - ax;
  const dy = e[i + 3]! - ay;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (
    !clip(-dx, ax - x0) ||
    !clip(dx, x1 - ax) ||
    !clip(-dy, ay - y0) ||
    !clip(dy, y1 - ay)
  ) {
    return false;
  }
  // The clipped part lies in the closed rectangle; it touches the interior
  // when its midpoint is strictly inside (the rectangle is convex).
  const t = (t0 + t1) / 2;
  const mx = ax + t * dx;
  const my = ay + t * dy;
  return mx > x0 && mx < x1 && my > y0 && my < y1;
}

/** Even-odd point in polygon over all edges. */
function inside(e: Float64Array, px: number, py: number): boolean {
  let odd = false;
  for (let i = 0; i < e.length; i += 4) {
    const ax = e[i]!;
    const ay = e[i + 1]!;
    const bx = e[i + 2]!;
    const by = e[i + 3]!;
    if (ay > py !== by > py) {
      const x = ax + ((py - ay) * (bx - ax)) / (by - ay);
      if (x > px) odd = !odd;
    }
  }
  return odd;
}

function edgesOf(rings: readonly Ring[]): Float64Array {
  const out: number[] = [];
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % ring.length]!;
      if (a[0] === b[0] && a[1] === b[1]) continue;
      out.push(mercX(a[0]), mercY(a[1]), mercX(b[0]), mercY(b[1]));
    }
  }
  return new Float64Array(out);
}

/** `worldTo`: also keep every tile on Earth from zoom 0 to this zoom. */
export function cover(
  rings: readonly Ring[],
  maxZoom: number,
  worldTo = -1,
): Intervals {
  const edges = edgesOf(rings);
  // Whole zooms are one run: zoom z ends where zoom z + 1 begins.
  const runs: number[] = worldTo < 0 ? [] : [0, zoomBase(worldTo + 1)];
  const all = Array.from({ length: edges.length / 4 }, (_, i) => i * 4);

  const addWhole = (z: number, d: number): void => {
    for (let zz = z; zz <= maxZoom; zz++) {
      const span = 4 ** (zz - z);
      const start = zoomBase(zz) + d * span;
      runs.push(start, start + span);
    }
  };

  const visit = (z: number, x: number, y: number, cand: number[]): void => {
    const side = 2 ** -z;
    const x0 = x * side;
    const y0 = y * side;
    const x1 = x0 + side;
    const y1 = y0 + side;
    const hits = cand.filter((i) => crossesInterior(edges, i, x0, y0, x1, y1));
    const d = hilbertIndex(z, x, y);
    if (hits.length === 0) {
      if (inside(edges, x0 + side / 2, y0 + side / 2)) addWhole(z, d);
      return;
    }
    const id = zoomBase(z) + d;
    runs.push(id, id + 1);
    if (z === maxZoom) return;
    for (const [cx, cy] of [
      [2 * x, 2 * y],
      [2 * x + 1, 2 * y],
      [2 * x, 2 * y + 1],
      [2 * x + 1, 2 * y + 1],
    ] as const) {
      visit(z + 1, cx, cy, hits);
    }
  };
  visit(0, 0, 0, all);
  return mergeIntervals(runs);
}

/** Sort and merge [start, end) pairs (overlapping or touching). */
export function mergeIntervals(flat: number[]): Intervals {
  const n = flat.length / 2;
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => flat[2 * a]! - flat[2 * b]!,
  );
  const out: number[] = [];
  for (const i of order) {
    const s = flat[2 * i]!;
    const e = flat[2 * i + 1]!;
    const last = out.length - 1;
    if (last > 0 && s <= out[last]!) {
      if (e > out[last]!) out[last] = e;
    } else {
      out.push(s, e);
    }
  }
  return new Float64Array(out);
}

/** Index of the first interval whose end is past id (binary search). */
export function firstEndingAfter(iv: Intervals, id: number): number {
  let lo = 0;
  let hi = iv.length / 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (iv[2 * mid + 1]! <= id) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Does [start, end) overlap any interval? */
export function overlaps(iv: Intervals, start: number, end: number): boolean {
  const i = firstEndingAfter(iv, start);
  return i < iv.length / 2 && iv[2 * i]! < end;
}

/** Tiles covered, summed over the intervals. */
export function count(iv: Intervals): number {
  let n = 0;
  for (let i = 0; i < iv.length; i += 2) n += iv[i + 1]! - iv[i]!;
  return n;
}

/** [west, south, east, north] of the rings. */
export function bboxOf(
  rings: readonly Ring[],
): [number, number, number, number] {
  let w = 180;
  let s = 90;
  let e = -180;
  let n = -90;
  for (const ring of rings) {
    for (const [lon, lat] of ring) {
      w = Math.min(w, lon);
      e = Math.max(e, lon);
      s = Math.min(s, lat);
      n = Math.max(n, lat);
    }
  }
  return [w, s, e, n];
}

/** Rings of every Polygon and MultiPolygon in a GeoJSON FeatureCollection. */
export function ringsOf(geojson: unknown): Ring[] {
  const rings: Ring[] = [];
  const features = (geojson as { features?: unknown[] })?.features ?? [];
  for (const f of features) {
    const g = (f as { geometry?: { type?: string; coordinates?: unknown } })
      ?.geometry;
    if (g?.type === "Polygon") rings.push(...(g.coordinates as Ring[]));
    else if (g?.type === "MultiPolygon") {
      for (const poly of g.coordinates as Ring[][]) rings.push(...poly);
    }
  }
  return rings;
}

/** The rectangle [west, south, east, north] as one ring. */
export function bboxRing(b: readonly [number, number, number, number]): Ring {
  const [w, s, e, n] = b;
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
    [w, s],
  ];
}
