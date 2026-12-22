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

export interface StartRef {
  /** The archive when there is no pointer object (TILES_KEY). */
  key: string;
  /** TILES_VERSION, as in RangeRef. */
  version: string;
  /** Object keys of the live-archive pointer and the regions manifest. */
  pointer: string;
  manifest: string;
}

export const startPath = (s: StartRef): string =>
  `/start?${query({ key: s.key, v: s.version, pointer: s.pointer, manifest: s.manifest })}`;

/**
 * Everything a data centre needs before its first tile, in one answer. Each
 * part names the next (the pointer names the archive, its header the metadata
 * block), so far from the bucket they used to cost a full trip each.
 */
export interface Start {
  /** The pointer object's text; null when there is none. */
  pointer: string | null;
  /** The manifest's text; null when there is none, absent when not sent. */
  manifest?: string | null;
  /** The live archive, its ETag and its first HEADER_BYTES. */
  key: string;
  etag: string;
  header: ArrayBuffer;
  /** The archive's JSON metadata block, as stored; null when not sent. */
  metadata: { offset: number; data: ArrayBuffer } | null;
}

/** A length, that many bytes of JSON, then the header and the metadata. */
export function packStart(start: Start): ArrayBuffer {
  const { header, metadata, ...rest } = start;
  const head = new TextEncoder().encode(
    JSON.stringify({
      ...rest,
      header: header.byteLength,
      metadata: metadata?.offset ?? null,
    }),
  );
  const out = new Uint8Array(
    4 + head.byteLength + header.byteLength + (metadata?.data.byteLength ?? 0),
  );
  new DataView(out.buffer).setUint32(0, head.byteLength, true);
  out.set(head, 4);
  out.set(new Uint8Array(header), 4 + head.byteLength);
  if (metadata) {
    out.set(
      new Uint8Array(metadata.data),
      4 + head.byteLength + header.byteLength,
    );
  }
  return out.buffer;
}

/** The reverse; null for anything packStart did not write. */
export function unpackStart(bytes: ArrayBuffer): Start | null {
  try {
    const body = 4 + new DataView(bytes).getUint32(0, true);
    const { header, metadata, ...rest } = JSON.parse(
      new TextDecoder().decode(bytes.slice(4, body)),
    ) as Omit<Start, "header" | "metadata"> & {
      header: number;
      metadata: number | null;
    };
    if (!rest.key || !rest.etag || body + header > bytes.byteLength) {
      return null;
    }
    return {
      ...rest,
      header: bytes.slice(body, body + header),
      metadata:
        metadata === null
          ? null
          : { offset: metadata, data: bytes.slice(body + header) },
    };
  } catch {
    return null;
  }
}

/**
 * GET: the paths worth loading ahead of time, as a JSON list. POST: load them
 * now. With a `key`, for that archive and not the live one: the refresh loads a
 * new archive before it switches the map to it.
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
