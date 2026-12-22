import type { Header } from "pmtiles";
import { guardedR2 } from "../breaker";
import { background, storeManifest, storedManifest } from "../edgecache";
import { storedObject } from "../storage/client";
import type { Env } from "../types";
import { manifestKey, manifestTtlMs, logEvent } from "./config";
import {
  GRID_ZOOM,
  REGION_MAXZOOM,
  cellBbox,
  cellId,
  cellOf,
  parseCell,
  type Cell,
} from "./grid";

export interface RegionEntry {
  cell: string;
  key: string;
  build: string;
  bytes: number;
  maxzoom: number;
  built: string;
}

export interface Manifest {
  version: number;
  grid_zoom: number;
  updated: string;
  upstream?: { url: string; build: string };
  /** Exact cells of the primary archive; when absent its header bounds apply. */
  primary?: { cells: string[] };
  regions: RegionEntry[];
}

export const EMPTY_MANIFEST: Manifest = {
  version: 0,
  grid_zoom: GRID_ZOOM,
  updated: "",
  regions: [],
};

/** Region archives live under one prefix and are named after their cell. */
export const REGION_KEY_RE =
  /^tiles\/regions\/6-(\d{1,2})-(\d{1,2})-[A-Za-z0-9]{1,16}\.pmtiles$/;

export function regionKeyMatchesCell(key: string, cell: string): boolean {
  const m = REGION_KEY_RE.exec(key);
  const c = parseCell(cell);
  return !!m && !!c && Number(m[1]) === c.x && Number(m[2]) === c.y;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Strict parse: null for anything that is not a valid manifest. */
export function parseManifest(text: string): Manifest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { version, grid_zoom, updated, upstream, primary, regions } = raw;
  if (!Number.isInteger(version) || (version as number) < 0) return null;
  if (grid_zoom !== GRID_ZOOM) return null;
  if (!Array.isArray(regions)) return null;
  const out: Manifest = {
    version: version as number,
    grid_zoom: GRID_ZOOM,
    updated: typeof updated === "string" ? updated : "",
    regions: [],
  };
  if (isRecord(upstream) && typeof upstream.url === "string") {
    out.upstream = {
      url: upstream.url,
      build: typeof upstream.build === "string" ? upstream.build : "",
    };
  }
  if (isRecord(primary) && Array.isArray(primary.cells)) {
    if (!primary.cells.every((c) => typeof c === "string" && parseCell(c))) {
      return null;
    }
    out.primary = { cells: primary.cells as string[] };
  }
  for (const r of regions) {
    if (!isRecord(r)) return null;
    const { cell, key, build, bytes, maxzoom, built } = r;
    if (typeof cell !== "string" || !parseCell(cell)) return null;
    if (typeof key !== "string" || !regionKeyMatchesCell(key, cell)) {
      return null;
    }
    out.regions.push({
      cell,
      key,
      build: typeof build === "string" ? build : "",
      bytes: typeof bytes === "number" ? bytes : 0,
      maxzoom:
        typeof maxzoom === "number" && maxzoom <= REGION_MAXZOOM
          ? maxzoom
          : REGION_MAXZOOM,
      built: typeof built === "string" ? built : "",
    });
  }
  return out;
}

interface Loaded {
  at: number;
  manifest: Manifest;
  primaryCells: Set<string> | null;
  byCell: Map<string, RegionEntry>;
}

const loaded = new WeakMap<R2Bucket, Loaded>();

function index(manifest: Manifest, at: number): Loaded {
  return {
    at,
    manifest,
    primaryCells: manifest.primary ? new Set(manifest.primary.cells) : null,
    byCell: new Map(manifest.regions.map((r) => [r.cell, r])),
  };
}

const MANIFEST_MAX_BYTES = 1_000_000;
/** After serving an old copy, look again this soon for the refreshed one. */
const RECHECK_MS = 5_000;

/** The manifest object's text, or null when there is none. */
async function readManifest(env: Env): Promise<string | null> {
  // A TTL of 0 asks for the bucket's own answer, so it skips the storage
  // Worker, whose copy may be half a minute old.
  const near =
    manifestTtlMs(env) > 0 ? await storedObject(env, manifestKey(env)) : null;
  const buf = near
    ? near.data
    : await guardedR2(env, async () => {
        const object = await env.MAPS_BUCKET.get(manifestKey(env));
        return object ? (object as R2ObjectBody).arrayBuffer() : null;
      });
  if (!buf) return null;
  if (buf.byteLength > MANIFEST_MAX_BYTES) return "";
  return new TextDecoder().decode(buf);
}

/**
 * Take a manifest that came with the start of the map (src/start.ts), so the
 * first tile does not wait for it. `null` means the bucket holds none. Anything
 * invalid is left for loadManifest to read and judge.
 */
export function primeManifest(env: Env, text: string | null): void {
  const ttl = manifestTtlMs(env);
  const now = Date.now();
  const have = loaded.get(env.MAPS_BUCKET);
  if (ttl <= 0 || (have && now - have.at < ttl)) return;
  const manifest = text === null ? EMPTY_MANIFEST : parseManifest(text);
  if (!manifest) return;
  loaded.set(env.MAPS_BUCKET, index(manifest, now));
  if (text !== null) storeManifest(env, manifestKey(env), text);
}

/** Read the manifest again and replace the data centre's copy, if it is valid. */
async function refreshStored(env: Env): Promise<void> {
  const text = await readManifest(env);
  if (text && parseManifest(text)) storeManifest(env, manifestKey(env), text);
}

/**
 * The manifest, held in memory for MANIFEST_TTL_SECONDS (60), then taken from
 * the data centre's cache, then from R2. A copy there that is older than the
 * TTL is still used, once, while a fresh one is fetched behind it, so no tile
 * waits for the bucket to answer "nothing changed". A TTL of 0 always reads R2.
 *
 * A failed or invalid read keeps the last good copy; with none, the manifest
 * is empty. An absent object is valid: no regions yet.
 */
export async function loadManifest(env: Env): Promise<Loaded> {
  const now = Date.now();
  const ttl = manifestTtlMs(env);
  const have = loaded.get(env.MAPS_BUCKET);
  if (have && now - have.at < ttl) return have;

  const accept = (manifest: Manifest, at: number): Loaded => {
    if (!have || have.manifest.version !== manifest.version) {
      logEvent("maps.manifest", {
        result: "loaded",
        version: manifest.version,
      });
    }
    const fresh = index(manifest, at);
    loaded.set(env.MAPS_BUCKET, fresh);
    return fresh;
  };

  const stored = ttl > 0 ? await storedManifest(env, manifestKey(env)) : null;
  const storedParsed = stored ? parseManifest(stored.text) : null;
  if (stored && storedParsed) {
    if (stored.ageMs < ttl) return accept(storedParsed, now);
    background(refreshStored(env));
    return accept(storedParsed, now - ttl + Math.min(RECHECK_MS, ttl));
  }

  try {
    // Through the R2 breaker: while it is open this throws at once and the
    // last good copy is kept (below), with no R2 call.
    const text = await readManifest(env);
    if (text === null) {
      logEvent("maps.manifest", { result: "missing" });
      const empty = index(EMPTY_MANIFEST, now);
      loaded.set(env.MAPS_BUCKET, empty);
      return empty;
    }
    const parsed = parseManifest(text);
    if (!parsed) {
      logEvent("maps.manifest", { result: "invalid" });
      throw new Error("invalid manifest");
    }
    if (ttl > 0) storeManifest(env, manifestKey(env), text);
    return accept(parsed, now);
  } catch (err) {
    logEvent("maps.manifest", { result: "stale", error: String(err) });
    const keep = have ? { ...have, at: now } : index(EMPTY_MANIFEST, now);
    loaded.set(env.MAPS_BUCKET, keep);
    return keep;
  }
}

export type Classification =
  | { kind: "primary" }
  | { kind: "region"; region: RegionEntry }
  | { kind: "missing"; cell: Cell };

export interface TileCoords {
  z: number;
  x: number;
  y: number;
}

function intersects(
  a: [number, number, number, number],
  header: Header,
): boolean {
  return (
    a[0] < header.maxLon &&
    a[2] > header.minLon &&
    a[1] < header.maxLat &&
    a[3] > header.minLat
  );
}

/** Whether where a tile lives depends on the manifest at all (see classify). */
export const needsManifest = (z: number): boolean =>
  z >= GRID_ZOOM && z <= REGION_MAXZOOM;

/**
 * Where a tile lives. Below the grid zoom, or deeper than a region holds, the
 * primary archive answers as it always did and no demand is ever created.
 */
export function classify(
  state: Loaded,
  header: Header,
  t: TileCoords,
): Classification {
  if (!needsManifest(t.z)) return { kind: "primary" };
  const cell = cellOf(t.z, t.x, t.y);
  const id = cellId(cell);
  const inPrimary = state.primaryCells
    ? state.primaryCells.has(id)
    : intersects(cellBbox(cell), header);
  if (inPrimary) return { kind: "primary" };
  const region = state.byCell.get(id);
  if (region && t.z <= region.maxzoom) return { kind: "region", region };
  return { kind: "missing", cell };
}
