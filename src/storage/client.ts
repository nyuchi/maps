import { breaker } from "../breaker";
import { logEvent } from "../regions/config";
import type { Env } from "../types";
import {
  EMPTY_TILE,
  OBJECT_ETAG,
  STORAGE_ORIGIN,
  objectPath,
  rangePath,
  startPath,
  tilePath,
  unpackStart,
  type RangeRef,
  type Start,
  type StartRef,
  type TileRef,
} from "./protocol";

/**
 * Reads through the storage Worker: one trip to a Worker that runs beside the
 * bucket, with a cache in front of it that the data centres of a region share.
 *
 * It is a shortcut, never a dependency. Every function here answers null when
 * there is no STORAGE binding, the call fails or is slow, or its breaker is
 * open, and the caller then reads R2 itself as it did before.
 */

const timeoutMs = (env: Env): number => {
  const n = Number(env.STORAGE_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 100 ? n : 2500;
};

interface Reply {
  status: number;
  headers: Headers;
  body: ArrayBuffer;
}

async function ask(env: Env, path: string): Promise<Reply | null> {
  const storage = env.STORAGE;
  if (!storage) return null;
  const guard = breaker(env, "storage");
  if (!guard.allow()) return null;
  try {
    const res = await storage.fetch(`${STORAGE_ORIGIN}${path}`, {
      signal: AbortSignal.timeout(timeoutMs(env)),
    });
    const body = await res.arrayBuffer();
    if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
    // An answer from the cache in front says nothing about the Worker behind
    // it, so it does not wipe out the failures counted so far.
    const cached = res.headers.get("Cf-Cache-Status") === "HIT";
    if (!cached || guard.state() !== "closed") guard.success();
    return { status: res.status, headers: res.headers, body };
  } catch (err) {
    guard.failure();
    logEvent("maps.storage", { result: "fallback", error: String(err) });
    return null;
  }
}

/** A tile's stored bytes; `data` is null when the archive does not hold it. */
export async function storedTile(
  env: Env,
  tile: TileRef,
): Promise<{ data: ArrayBuffer | null } | null> {
  const reply = await ask(env, tilePath(tile));
  if (reply?.status !== 200) return null;
  return { data: reply.headers.get(EMPTY_TILE) ? null : reply.body };
}

/** One header, directory or metadata read. */
export async function storedRange(
  env: Env,
  range: RangeRef,
): Promise<{ data: ArrayBuffer; etag?: string } | null> {
  const reply = await ask(
    env,
    rangePath({ ...range, version: env.TILES_VERSION }),
  );
  if (reply?.status !== 200) return null;
  const etag = reply.headers.get(OBJECT_ETAG);
  return { data: reply.body, ...(etag ? { etag } : {}) };
}

/** A whole small object; `data` is null when the bucket does not hold it. */
export async function storedObject(
  env: Env,
  key: string,
): Promise<{ data: ArrayBuffer | null; etag?: string } | null> {
  const reply = await ask(env, objectPath(key));
  if (reply?.status === 404) return { data: null };
  if (reply?.status !== 200) return null;
  const etag = reply.headers.get(OBJECT_ETAG);
  return { data: reply.body, ...(etag ? { etag } : {}) };
}

/** The pointer, the manifest and the live archive's header in one trip. */
export async function storedStart(
  env: Env,
  start: StartRef,
): Promise<Start | null> {
  const reply = await ask(env, startPath(start));
  return reply?.status === 200 ? unpackStart(reply.body) : null;
}
