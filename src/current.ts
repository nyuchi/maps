import { guardedR2 } from "./breaker";
import { logEvent } from "./regions/config";
import type { Env } from "./types";

/**
 * Which base-map archive is live, chosen by an object in the bucket rather
 * than by a deploy-time var.
 *
 * The weekly refresh (`.github/workflows/tiles-refresh.yml`) uploads a new
 * archive under its own key, checks it, and only then rewrites this pointer.
 * A deploy never touches R2, so the switch survives deploys; rolling back is
 * rewriting the pointer to the previous archive. The pointer's `version` is
 * the edge cache key segment, so a switch retires every cached tile of the
 * old archive at once, as bumping TILES_VERSION does.
 *
 * With no pointer object the Worker uses TILES_KEY and TILES_VERSION exactly
 * as before. A pointer that cannot be read or parsed keeps the last good one
 * in this isolate, or falls back to the vars when there is none.
 */
export interface CurrentArchive {
  /** Object key of the live archive. */
  key: string;
  /** Edge cache key segment for tiles of this archive. */
  version: string;
}

export interface Pointer extends CurrentArchive {
  /** Protomaps build the archive was cut from (YYYYMMDD), informational. */
  build?: string;
  /** When the pointer was written (ISO 8601), informational. */
  updated?: string;
  /** The archive it replaced, kept for rollback. */
  previous?: CurrentArchive;
}

export const DEFAULT_POINTER_KEY = "tiles/current.json";
const POINTER_TTL_MS = 60_000;
const POINTER_MAX_BYTES = 64 * 1024;

/** Relative key under tiles/, ending .pmtiles, with no `..` or empty part. */
const KEY_RE = /^tiles\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.pmtiles$/;
const VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const pointerKey = (env: Env): string =>
  env.TILES_POINTER_KEY || DEFAULT_POINTER_KEY;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function archiveOf(v: unknown): CurrentArchive | null {
  if (!isRecord(v)) return null;
  const { key, version } = v;
  if (typeof key !== "string" || typeof version !== "string") return null;
  if (!KEY_RE.test(key)) return null;
  if (key.split("/").some((part) => part === "." || part === "..")) return null;
  if (!VERSION_RE.test(version)) return null;
  return { key, version };
}

/** Strict parse: null for anything that is not a valid pointer. */
export function parsePointer(text: string): Pointer | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const live = archiveOf(raw);
  if (!live || !isRecord(raw)) return null;
  const out: Pointer = { ...live };
  if (typeof raw.build === "string") out.build = raw.build;
  if (typeof raw.updated === "string") out.updated = raw.updated;
  const previous = archiveOf(raw.previous);
  if (previous) out.previous = previous;
  return out;
}

interface Held {
  at: number;
  /** null: no pointer object, the vars apply. */
  pointer: Pointer | null;
}

const held = new WeakMap<R2Bucket, Held>();

/** The archive named by TILES_KEY and TILES_VERSION (the pre-pointer behaviour). */
export function fromVars(env: Env, defaultKey: string): CurrentArchive {
  return {
    key: env.TILES_KEY || defaultKey,
    version: env.TILES_VERSION ?? "",
  };
}

/**
 * The live base-map archive. The pointer is held in memory for 60 seconds per
 * isolate, so a switch reaches every isolate within a minute and costs one
 * small R2 read per isolate per minute.
 */
export async function currentArchive(
  env: Env,
  defaultKey: string,
): Promise<CurrentArchive> {
  const now = Date.now();
  const have = held.get(env.MAPS_BUCKET);
  if (have && now - have.at < POINTER_TTL_MS) {
    return have.pointer ?? fromVars(env, defaultKey);
  }
  try {
    // Through the R2 breaker and timeout (src/breaker.ts): while it is open
    // this throws at once and the last good pointer is kept (below).
    const buf = await guardedR2(env, async () => {
      const object = await env.MAPS_BUCKET.get(pointerKey(env));
      return object ? (object as R2ObjectBody).arrayBuffer() : null;
    });
    if (!buf) {
      // No pointer is the normal state before the first refresh: not logged.
      held.set(env.MAPS_BUCKET, { at: now, pointer: null });
      return fromVars(env, defaultKey);
    }
    const parsed =
      buf.byteLength <= POINTER_MAX_BYTES
        ? parsePointer(new TextDecoder().decode(buf))
        : null;
    if (!parsed) throw new Error("invalid pointer");
    if (!have || have.pointer?.key !== parsed.key) {
      logEvent("maps.pointer", {
        result: "loaded",
        key: parsed.key,
        version: parsed.version,
      });
    }
    held.set(env.MAPS_BUCKET, { at: now, pointer: parsed });
    return parsed;
  } catch (err) {
    logEvent("maps.pointer", { result: "stale", error: String(err) });
    const keep: Held = { at: now, pointer: have?.pointer ?? null };
    held.set(env.MAPS_BUCKET, keep);
    return keep.pointer ?? fromVars(env, defaultKey);
  }
}
