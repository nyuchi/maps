/**
 * How the public Worker (`nyuchi-maps`) asks the storage Worker
 * (`nyuchi-maps-storage`, src/storage/worker.ts) for bytes.
 *
 * The path and query ARE the cache key, so both sides and the preloader build
 * them here and nowhere else. Every tile names the ETag of the archive it was
 * cut from: a new archive means new keys, and an entry can be unused but never
 * wrong.
 */

export interface TileRef {
  key: string;
  etag: string;
  z: number;
  x: number;
  y: number;
}

export interface RangeRef {
  key: string;
  offset: number;
  length: number;
  /** Absent only for the header read, which is how the ETag is learned. */
  etag?: string;
  /**
   * TILES_VERSION, for that header read: without it, a new archive under the
   * same key would be described by the old one's cached header, and the old
   * archive's tiles would be served, and kept, under the new version.
   */
  version?: string;
}

const query = (params: Record<string, string | number | undefined>): string =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");

export const tilePath = (t: TileRef): string =>
  `/tile/${t.z}/${t.x}/${t.y}?${query({ key: t.key, etag: t.etag })}`;

export const rangePath = (r: RangeRef): string =>
  `/range?${query({ key: r.key, offset: r.offset, length: r.length, ...(r.etag ? { etag: r.etag } : { v: r.version ?? "" }) })}`;

export const objectPath = (key: string): string => `/object?${query({ key })}`;

/**
 * POST: fill the cache now. With a `key`, for that archive and not the live
 * one: the refresh loads a new archive before it switches the map to it.
 */
export const PRELOAD_PATH = "/preload";
export const preloadPath = (key: string): string =>
  `${PRELOAD_PATH}?${query({ key })}`;

/** The host is not part of the cache key; it only has to make a valid URL. */
export const STORAGE_ORIGIN = "https://storage.internal";

/** The R2 object's ETag, without quotes. */
export const OBJECT_ETAG = "X-Object-ETag";
/** "1" when the archive holds no such tile. The status is 200, with no body. */
export const EMPTY_TILE = "X-Empty-Tile";

/** What the PMTiles library asks for first: the header and root directory. */
export const HEADER_BYTES = 16384;
