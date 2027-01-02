import type { Header } from "./pmtiles";

/**
 * The refresh's decisions, kept free of I/O so they are easy to test: which
 * build to take, whether a new archive is fit to serve, what the pointer
 * becomes, and which old archives may go.
 */

export const ARCHIVE_PREFIX = "tiles/basemap/";
export const TMP_PREFIX = "tiles/tmp/";
export const BUILDS_URL = "https://build-metadata.protomaps.dev/builds.json";
export const BUILD_HOST = "build.protomaps.com";
export const buildUrl = (build: string): string =>
  `https://${BUILD_HOST}/${build}.pmtiles`;
/** The tile schema major version @protomaps/basemaps 5.x styles read. */
export const SCHEMA_MAJOR = 4;
export const MAX_ZOOM = 14;
/**
 * The refresh keeps the whole world to this zoom (1,365 tiles), so a map
 * opened outside the regions shows coasts, countries and big cities instead of
 * nothing. One less than the region grid (z6), where on-demand cells start.
 */
export const WORLD_ZOOM = 5;
/** Archives older than this, and neither live nor previous, are removed. */
export const GRACE_DAYS = 14;

const BUILD_RE = /^(\d{8})\.pmtiles$/;

export interface Build {
  build: string;
  version: string;
  major: number;
  size: number;
}

export type BuildChoice =
  | ({ action: "refresh" } & Build)
  | ({ action: "skip"; reason: string } & Build)
  | { action: "fail"; reason: string };

export function pickBuild(
  builds: unknown,
  opts: {
    currentBuild?: string;
    skipThrough?: string;
    requested?: string;
    force?: boolean;
  },
): BuildChoice {
  const usable: Build[] = [];
  for (const b of Array.isArray(builds) ? builds : []) {
    const m = BUILD_RE.exec(String((b as { key?: unknown })?.key ?? ""));
    const version = (b as { version?: unknown })?.version;
    if (!m || typeof version !== "string") continue;
    usable.push({
      build: m[1]!,
      version,
      major: Number(version.split(".")[0]),
      size: Number((b as { size?: unknown }).size) || 0,
    });
  }
  usable.sort((a, b) => b.build.localeCompare(a.build));
  if (opts.requested) {
    const hit = usable.find((b) => b.build === opts.requested);
    if (!hit)
      return {
        action: "fail",
        reason: `build ${opts.requested} is not listed`,
      };
    if (hit.major !== SCHEMA_MAJOR) {
      return {
        action: "fail",
        reason: `build ${hit.build} has schema ${hit.version}; the styles expect ${SCHEMA_MAJOR}.x`,
      };
    }
    return { action: "refresh", ...hit };
  }
  const newest = usable[0];
  if (!newest) return { action: "fail", reason: "no builds listed" };
  if (newest.major !== SCHEMA_MAJOR) {
    return {
      action: "fail",
      reason: `newest build ${newest.build} has schema ${newest.version}; the styles expect ${SCHEMA_MAJOR}.x. Check @protomaps/basemaps before refreshing.`,
    };
  }
  if (!opts.force && opts.currentBuild && newest.build <= opts.currentBuild) {
    return {
      action: "skip",
      reason: `live archive is already build ${opts.currentBuild}`,
      ...newest,
    };
  }
  if (!opts.force && opts.skipThrough && newest.build <= opts.skipThrough) {
    return {
      action: "skip",
      reason: `build ${opts.skipThrough} was rolled back; waiting for a newer one`,
      ...newest,
    };
  }
  return { action: "refresh", ...newest };
}

export function tileOf(
  lon: number,
  lat: number,
  z: number,
): { z: number; x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const r = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n,
  );
  return { z, x, y };
}

export const SAMPLE_PLACES: ReadonlyArray<[string, number, number]> = [
  ["Harare", 31.0492, -17.8292],
  ["Mutare", 32.6709, -18.9707],
  ["Bulawayo", 28.5833, -20.15],
  ["Nairobi", 36.8219, -1.2921],
  ["Lagos", 3.3792, 6.5244],
  ["Cairo", 31.2357, 30.0444],
  ["Antananarivo", 47.5079, -18.8792],
  ["Singapore", 103.8198, 1.3521],
  ["Jakarta", 106.8456, -6.2088],
  ["Manila", 120.9842, 14.5995],
];

export interface Sample {
  name: string;
  z: number;
  x: number;
  y: number;
}

/**
 * z0, then z8 and the deepest zoom at each sample place inside the bounds.
 * With `worldTo`, first a tile of that zoom far outside the regions.
 */
export function sampleTiles(
  maxZoom: number,
  bounds: readonly [number, number, number, number],
  worldTo?: number,
): Sample[] {
  const out: Sample[] = [{ name: "world", z: 0, x: 0, y: 0 }];
  if (worldTo !== undefined)
    out.push({ name: "Rio de Janeiro", ...tileOf(-43.2, -22.9, worldTo) });
  const [w, s, e, n] = bounds;
  for (const [name, lon, lat] of SAMPLE_PLACES) {
    if (lon < w || lon > e || lat < s || lat > n) continue;
    for (const z of [8, maxZoom]) out.push({ name, ...tileOf(lon, lat, z) });
  }
  return out;
}

/** z0, the z6 cell itself, and two deeper zooms at five places in it. */
export function cellSamples(
  cell: string,
  [w, s, e, n]: readonly [number, number, number, number],
  maxZoom: number,
): Sample[] {
  const out: Sample[] = [{ name: "world", z: 0, x: 0, y: 0 }];
  const at = (fx: number, fy: number): [number, number] => [
    w + (e - w) * fx,
    s + (n - s) * fy,
  ];
  out.push({ name: `cell ${cell}`, ...tileOf(...at(0.5, 0.5), 6) });
  for (const [name, fx, fy] of [
    ["middle", 0.5, 0.5],
    ["south west", 0.25, 0.25],
    ["south east", 0.75, 0.25],
    ["north west", 0.25, 0.75],
    ["north east", 0.75, 0.75],
  ] as const) {
    for (const z of [10, maxZoom])
      out.push({ name: `${name} of ${cell}`, ...tileOf(...at(fx, fy), z) });
  }
  return out;
}

export interface CheckInput {
  header: Header;
  bytes: number;
  /** Size of the archive it would replace; 0 when unknown. */
  previousBytes: number;
  maxZoom: number;
  bounds: readonly [number, number, number, number];
  /** Sample tiles: did the new archive hold them, and equal the source's? */
  samples: Array<Sample & { found: boolean; same: boolean }>;
  /** Smallest acceptable archive. */
  minBytes: number;
}

/** Every reason the new archive is not fit to serve; empty when it is. */
export function checkArchive(c: CheckInput): string[] {
  const problems: string[] = [];
  const h = c.header;
  if (h.tileType !== 1) problems.push(`tile type ${h.tileType}, not MVT`);
  if (h.tileCompression !== 2)
    problems.push(`tile compression ${h.tileCompression}, not gzip`);
  if (h.minZoom !== 0) problems.push(`minzoom ${h.minZoom}, not 0`);
  if (h.maxZoom !== c.maxZoom)
    problems.push(`maxzoom ${h.maxZoom}, not ${c.maxZoom}`);
  if (!h.clustered) problems.push("archive is not clustered");
  const [w, s, e, n] = c.bounds;
  const m = 0.5;
  if (
    h.minLon > w + m ||
    h.minLat > s + m ||
    h.maxLon < e - m ||
    h.maxLat < n - m
  ) {
    problems.push("bounds do not cover the regions");
  }
  if (c.bytes < c.minBytes)
    problems.push(`archive is ${c.bytes} bytes, under ${c.minBytes}`);
  if (c.previousBytes > 0) {
    const ratio = c.bytes / c.previousBytes;
    if (ratio < 0.8 || ratio > 1.25) {
      problems.push(
        `archive is ${Math.round(ratio * 100)}% of the live one (80 to 125% expected)`,
      );
    }
  }
  for (const t of c.samples) {
    if (!t.found)
      problems.push(`tile ${t.z}/${t.x}/${t.y} (${t.name}) is missing`);
    else if (!t.same)
      problems.push(
        `tile ${t.z}/${t.x}/${t.y} (${t.name}) differs from the build`,
      );
  }
  return problems;
}

export interface PointerDoc {
  key: string;
  version: string;
  build?: string;
  updated?: string;
  bytes?: number;
  schema?: string;
  previous?: { key: string; version: string };
  skip_through?: string;
  rolled_back_from?: { key: string; version: string };
}

export function nextPointer(o: {
  build: string;
  run: string;
  key: string;
  bytes: number;
  schema: string;
  now: string;
  current: PointerDoc | null;
  fallback: { key: string; version: string };
}): PointerDoc {
  const prev = o.current ?? o.fallback;
  return {
    key: o.key,
    version: `b${o.build}-${o.run}`,
    build: o.build,
    updated: o.now,
    bytes: o.bytes,
    schema: o.schema,
    previous: { key: prev.key, version: prev.version },
  };
}

export function rollbackPointer(
  current: PointerDoc | null,
  now: string,
): PointerDoc | null {
  if (!current?.previous?.key) return null;
  return {
    key: current.previous.key,
    // A fresh version, so tiles cached since the switch are retired too.
    version:
      `${current.previous.version}-r${now.replace(/\D/g, "").slice(0, 12)}`.slice(
        0,
        64,
      ),
    updated: now,
    rolled_back_from: { key: current.key, version: current.version },
    // The weekly run skips builds up to this one, so it does not put the
    // rolled-back build straight back.
    ...(current.build ? { skip_through: current.build } : {}),
  };
}

export function cleanupPlan(
  objects: ReadonlyArray<{ key: string; uploaded: number }>,
  o: { current: PointerDoc | null; nowMs: number; graceDays: number },
): string[] {
  const keep = new Set(
    [o.current?.key, o.current?.previous?.key].filter(Boolean),
  );
  const cutoff = o.nowMs - o.graceDays * 86_400_000;
  return objects
    .filter(
      (x) =>
        x.key.startsWith(ARCHIVE_PREFIX) &&
        x.key.endsWith(".pmtiles") &&
        !keep.has(x.key) &&
        x.uploaded < cutoff,
    )
    .map((x) => x.key);
}

/** A tile ETag is `"<archive etag>:z/x/y"` (src/index.ts). */
export function servesArchive(
  tileEtag: string | null,
  archiveEtag: string,
): boolean {
  const archive = archiveEtag.replace(/"/g, "");
  if (!tileEtag || !archive) return false;
  return tileEtag
    .replace(/^W\//, "")
    .replace(/^"/, "")
    .startsWith(`${archive}:`);
}
