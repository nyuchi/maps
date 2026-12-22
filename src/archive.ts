import {
  Compression,
  EtagMismatch,
  PMTiles,
  ResolvedValueCache,
  TileType,
  type Entry,
  type Header,
  type RangeResponse,
  type Source,
} from "pmtiles";
import { guardedR2 } from "./breaker";
import { archiveBytes } from "./edgecache";
import { storedRange } from "./storage/client";
import type { Env } from "./types";

export const DEFAULT_TILES_KEY = "tiles/nyuchi-maps.pmtiles";

/** The archive object is absent from the bucket. */
export class ArchiveMissingError extends Error {
  constructor(key: string) {
    super(`archive not found: ${key}`);
  }
}

/** The archive uses a tile compression the edge cannot pass through. */
export class UnsupportedCompressionError extends Error {}

/**
 * PMTiles Source over an R2 binding: every read is an R2 range read, through
 * the R2 circuit breaker and timeout (src/breaker.ts).
 */
class R2Source implements Source {
  constructor(
    private readonly env: Env,
    private readonly key: string,
  ) {}

  getKey(): string {
    return this.key;
  }

  async getBytes(
    offset: number,
    length: number,
    _signal?: AbortSignal,
    etag?: string,
  ): Promise<RangeResponse> {
    const bucket = this.env.MAPS_BUCKET;
    const result = await guardedR2(this.env, async () => {
      const object = await bucket.get(this.key, {
        range: { offset, length },
        onlyIf: etag ? { etagMatches: etag } : undefined,
      });
      if (!object) return null;
      // R2 answers a failed precondition with metadata and no body: the
      // archive was replaced between two reads.
      if (!("body" in object) || !object.body) return "mismatch" as const;
      return { data: await object.arrayBuffer(), etag: object.etag };
    });
    if (result === null) throw new ArchiveMissingError(this.key);
    if (result === "mismatch") throw new EtagMismatch();
    return result;
  }

  /**
   * The same archive for its small shared parts (header, directories,
   * metadata), read through the data centre's cache (src/edgecache.ts), then
   * the storage Worker (src/storage/), then the bucket.
   */
  shared(refresh = false): Source {
    return {
      getKey: () => this.key,
      getBytes: (offset, length, signal, etag) =>
        archiveBytes(
          this.env,
          { key: this.key, offset, length, etag },
          async () => {
            // `refresh` means a kept header was wrong: only the bucket knows.
            const near = refresh
              ? null
              : await storedRange(this.env, {
                  key: this.key,
                  offset,
                  length,
                  etag,
                });
            return near ?? this.getBytes(offset, length, signal, etag);
          },
          refresh,
        ),
    };
  }
}

/**
 * Directory and header caches live per bucket binding, per isolate.
 *
 * ResolvedValueCache, not SharedPromiseCache, on purpose: it stores only
 * values that resolved. SharedPromiseCache stores the promise before it
 * settles and never drops a rejection, so one missing archive or one
 * transient R2 error would poison every later request in the isolate; it
 * also shares promises between requests, which Workers cannot do (I/O
 * belongs to the request that started it). Here a failure caches nothing and
 * the next request simply tries again. The key includes the archive ETag, so
 * a replaced archive is picked up on the next ETag mismatch.
 */
const archiveCaches = new WeakMap<R2Bucket, ResolvedValueCache>();

/**
 * The isolate's cache, filled from the data centre's cache before R2. A tile's
 * own bytes do not pass through here: the library reads those from the source.
 */
class SharedDirectoryCache extends ResolvedValueCache {
  /** Archives whose stored header was found to be out of date. */
  private readonly replaced = new Set<string>();

  override getHeader(source: Source): Promise<Header> {
    if (!(source instanceof R2Source)) return super.getHeader(source);
    const key = source.getKey();
    const refresh = !this.cache.has(key) && this.replaced.delete(key);
    return super.getHeader(source.shared(refresh));
  }

  override getDirectory(
    source: Source,
    offset: number,
    length: number,
    header: Header,
    signal?: AbortSignal,
  ): Promise<Entry[]> {
    return super.getDirectory(
      source instanceof R2Source ? source.shared() : source,
      offset,
      length,
      header,
      signal,
    );
  }

  /**
   * The library calls this on an ETag mismatch and reads the header again
   * without waiting, so the note is taken before anything asynchronous: the
   * next header read then skips the stored copy and replaces it.
   */
  override invalidate(source: Source): Promise<void> {
    this.replaced.add(source.getKey());
    return super.invalidate(source);
  }
}

/** Tile bytes are passed through still compressed (see tileEncoding). */
export const passThrough = async (buf: ArrayBuffer): Promise<ArrayBuffer> =>
  buf;

function cacheFor(env: Env): ResolvedValueCache {
  let cache = archiveCaches.get(env.MAPS_BUCKET);
  if (!cache) {
    cache = new SharedDirectoryCache(200);
    archiveCaches.set(env.MAPS_BUCKET, cache);
  }
  return cache;
}

export function openArchive(env: Env, key: string): PMTiles {
  const source = new R2Source(env, key);
  // The cache decompresses directories itself; this decompress only touches
  // tile bytes, which the client can inflate.
  return new PMTiles(source, cacheFor(env), passThrough);
}

/** One range of an archive straight from the bucket (the storage Worker). */
export function readRange(
  env: Env,
  key: string,
  offset: number,
  length: number,
  etag?: string,
): Promise<RangeResponse> {
  return new R2Source(env, key).getBytes(offset, length, undefined, etag);
}

/** Drop what this isolate holds for an archive that was replaced. */
export function forgetArchive(env: Env, key: string): Promise<void> {
  return cacheFor(env).invalidate(new R2Source(env, key));
}

/**
 * An archive reader with its own empty cache: for verifying an object that
 * may have just been (re)uploaded under a key this isolate has seen before.
 */
export function openArchiveUncached(env: Env, key: string): PMTiles {
  return new PMTiles(
    new R2Source(env, key),
    new ResolvedValueCache(8),
    passThrough,
  );
}

async function gunzip(bytes: ArrayBuffer): Promise<ArrayBuffer> {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

/**
 * Parse the archive's JSON metadata block. Only none (1) and gzip (2) are
 * handled; anything else yields null rather than an error, because metadata
 * only enriches the TileJSON.
 */
export async function decodeMetadata(
  bytes: ArrayBuffer,
  compression: Compression,
): Promise<Record<string, unknown> | null> {
  try {
    let raw = bytes;
    if (compression === Compression.Gzip) raw = await gunzip(bytes);
    else if (
      compression !== Compression.None &&
      compression !== Compression.Unknown
    ) {
      return null;
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const metadataCache = new WeakMap<
  R2Bucket,
  Map<string, Record<string, unknown> | null>
>();

/** `vector_layers` from the archive metadata, cached per archive ETag. */
export async function vectorLayers(
  env: Env,
  key: string,
  header: Header,
): Promise<unknown[] | null> {
  let perBucket = metadataCache.get(env.MAPS_BUCKET);
  if (!perBucket) {
    perBucket = new Map();
    metadataCache.set(env.MAPS_BUCKET, perBucket);
  }
  const cacheKey = `${key}|${header.etag ?? ""}`;
  let meta = perBucket.get(cacheKey);
  if (meta === undefined) {
    const source = new R2Source(env, key).shared();
    const { data } = await source.getBytes(
      header.jsonMetadataOffset,
      header.jsonMetadataLength,
      undefined,
      header.etag,
    );
    meta = await decodeMetadata(data, header.internalCompression);
    if (perBucket.size > 16) perBucket.clear();
    perBucket.set(cacheKey, meta);
  }
  const layers = meta?.vector_layers;
  return Array.isArray(layers) ? layers : null;
}

/**
 * What a TileJSON needs from an archive: its header and, for vector tiles,
 * `vector_layers`. An archive replaced since its header was kept is read again
 * once. The library does that for tiles only, and a map asks for no tile until
 * it has the TileJSON.
 */
export async function describeArchive(
  env: Env,
  key: string,
): Promise<{ header: Header; layers: unknown[] | null }> {
  const attempt = async () => {
    const header = await openArchive(env, key).getHeader();
    const layers =
      header.tileType === TileType.Mvt
        ? await vectorLayers(env, key, header)
        : null;
    return { header, layers };
  };
  try {
    return await attempt();
  } catch (err) {
    if (!(err instanceof EtagMismatch)) throw err;
    await forgetArchive(env, key);
    return attempt();
  }
}

const EXT: Partial<Record<TileType, string>> = {
  [TileType.Mvt]: "mvt",
  [TileType.Png]: "png",
  [TileType.Jpeg]: "jpg",
  [TileType.Webp]: "webp",
  [TileType.Avif]: "avif",
  [TileType.Mlt]: "mlt",
};

const CONTENT_TYPE: Record<string, string> = {
  mvt: "application/vnd.mapbox-vector-tile",
  mlt: "application/vnd.maplibre-vector-tile",
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
};

export function tileExt(header: Header): string | undefined {
  return EXT[header.tileType];
}

export function tileContentType(ext: string): string {
  return CONTENT_TYPE[ext] ?? "application/octet-stream";
}

/** Content-Encoding for the stored tile bytes; throws when unsupported. */
export function tileEncoding(header: Header): "gzip" | null {
  if (header.tileCompression === Compression.Gzip) return "gzip";
  if (
    header.tileCompression === Compression.None ||
    header.tileCompression === Compression.Unknown
  ) {
    return null;
  }
  throw new UnsupportedCompressionError(
    `tile compression ${header.tileCompression} is not supported`,
  );
}
