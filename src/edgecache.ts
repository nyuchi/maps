import { waitUntil } from "cloudflare:workers";
import { baseUrl } from "./http";
import type { Env } from "./types";

/**
 * Small, shared reads kept in the data centre's own cache.
 *
 * The bucket lives in one region, so every R2 read from far away costs a full
 * trip there. A tile needs up to three small reads before its own bytes (the
 * archive header, the regions manifest, one directory), one after the other.
 * They are the same for thousands of tiles, but an isolate's memory only helps
 * the requests that land on that isolate, and most do not. Here the first
 * request in a data centre pays for them and the rest do not.
 *
 * Tile bytes are not stored here: the finished tile response is, in
 * src/index.ts. The cache is best effort. Any fault in it is a miss, and the
 * caller reads R2 as before.
 */

/** When an entry was stored (ms since the epoch), for callers that age it. */
const STORED_AT = "X-Stored-At";
const ARCHIVE_ETAG = "X-Archive-ETag";

/** The header can change under the same key, so it is held for a day. */
const HEADER_TTL_SECONDS = 86_400;
/** Keyed by the archive's ETag, so an entry can never be wrong, only unused. */
const DIRECTORY_TTL_SECONDS = 30 * 86_400;

export const edgeCache = (env: Env): Cache | null =>
  env.EDGE_CACHE === "off" ? null : caches.default;

/** Work that must finish but that no response waits for. */
export function background(work: Promise<unknown>): void {
  const settled = work.catch((err: unknown) => {
    console.error("background work failed, request unaffected", err);
  });
  try {
    waitUntil(settled);
  } catch {
    // No request context (some tests): let it run on its own.
  }
}

/**
 * Cache keys live under a path no route serves, on our own origin: a request
 * from outside for one of them runs the Worker and gets a 404.
 */
function keyFor(env: Env, name: string, params: Record<string, string>) {
  const url = new URL(
    `/__edge/${name}`,
    baseUrl(env, "https://maps.nyuchi.com"),
  );
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new Request(url);
}

async function read(cache: Cache, key: Request): Promise<Response | null> {
  try {
    return (await cache.match(key)) ?? null;
  } catch (err) {
    console.error("edge cache read failed, using storage", err);
    return null;
  }
}

function store(
  cache: Cache,
  key: Request,
  body: ArrayBuffer | string,
  seconds: number,
  headers: Record<string, string> = {},
): void {
  background(
    cache.put(
      key,
      new Response(body, {
        headers: {
          ...headers,
          "Cache-Control": `public, max-age=${seconds}`,
          [STORED_AT]: String(Date.now()),
        },
      }),
    ),
  );
}

export interface ArchiveBytes {
  data: ArrayBuffer;
  etag?: string;
}

/**
 * One header, directory or metadata read of an archive. With an `etag` the
 * entry is keyed by it. Without one it is the header, the read that learns the
 * ETag, keyed by TILES_VERSION. `refresh` skips the stored copy and replaces
 * it: used when the archive turned out to have changed.
 */
export async function archiveBytes(
  env: Env,
  range: { key: string; offset: number; length: number; etag?: string },
  load: () => Promise<ArchiveBytes>,
  refresh = false,
): Promise<ArchiveBytes> {
  const cache = edgeCache(env);
  if (!cache) return load();
  const key = keyFor(env, "archive", {
    key: range.key,
    ...(range.etag ? { etag: range.etag } : { v: env.TILES_VERSION ?? "" }),
    offset: String(range.offset),
    length: String(range.length),
  });
  if (!refresh) {
    const hit = await read(cache, key);
    if (hit) {
      const etag = hit.headers.get(ARCHIVE_ETAG);
      return {
        data: await hit.arrayBuffer(),
        ...(etag ? { etag } : {}),
      };
    }
  }
  const fresh = await load();
  store(
    cache,
    key,
    fresh.data,
    range.etag ? DIRECTORY_TTL_SECONDS : HEADER_TTL_SECONDS,
    fresh.etag ? { [ARCHIVE_ETAG]: fresh.etag } : {},
  );
  return fresh;
}

/** How long a manifest copy may be served while a newer one is fetched. */
const MANIFEST_KEEP_SECONDS = 86_400;

export interface StoredText {
  text: string;
  ageMs: number;
}

/** The stored regions manifest and its age, or null. */
export async function storedManifest(
  env: Env,
  objectKey: string,
): Promise<StoredText | null> {
  const cache = edgeCache(env);
  if (!cache) return null;
  const hit = await read(cache, keyFor(env, "manifest", { key: objectKey }));
  if (!hit) return null;
  const at = Number(hit.headers.get(STORED_AT));
  return {
    text: await hit.text(),
    ageMs: Number.isFinite(at) && at > 0 ? Date.now() - at : Infinity,
  };
}

export function storeManifest(env: Env, objectKey: string, text: string): void {
  const cache = edgeCache(env);
  if (!cache) return;
  store(
    cache,
    keyFor(env, "manifest", { key: objectKey }),
    text,
    MANIFEST_KEEP_SECONDS,
    { "Content-Type": "application/json" },
  );
}

/** How long a pointer copy may be served while a newer one is fetched. */
const POINTER_KEEP_SECONDS = 86_400;

/**
 * The live-archive pointer (src/current.ts) and its age, or null. Every tile
 * needs the pointer before its cache lookup, so it is kept here as the
 * manifest is: a stored "" means the bucket has no pointer object.
 */
export async function storedPointer(
  env: Env,
  objectKey: string,
): Promise<StoredText | null> {
  const cache = edgeCache(env);
  if (!cache) return null;
  const hit = await read(cache, keyFor(env, "pointer", { key: objectKey }));
  if (!hit) return null;
  const at = Number(hit.headers.get(STORED_AT));
  return {
    text: await hit.text(),
    ageMs: Number.isFinite(at) && at > 0 ? Date.now() - at : Infinity,
  };
}

export function storePointer(env: Env, objectKey: string, text: string): void {
  const cache = edgeCache(env);
  if (!cache) return;
  store(
    cache,
    keyFor(env, "pointer", { key: objectKey }),
    text,
    POINTER_KEEP_SECONDS,
    { "Content-Type": "application/json" },
  );
}
