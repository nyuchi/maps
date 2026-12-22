/**
 * The parts of the PMTiles v3 format the refresh needs: the header, the
 * directory encoding and the Hilbert tile ids. Written out here rather than
 * taken from the `pmtiles` package because the package reads archives and
 * the refresh has to write one. The format: https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md
 *
 * Offsets reach far past 2^32 (the planet build is about 140 GB), so every
 * 64-bit field is handled as a JavaScript number, which is exact to 2^53.
 */

export const HEADER_BYTES = 127;
/** The root directory must end within the first 16 KiB of the archive. */
export const ROOT_LIMIT = 16_384 - HEADER_BYTES;

export const Compression = { Unknown: 0, None: 1, Gzip: 2 } as const;
export const TileType = { Unknown: 0, Mvt: 1 } as const;

export interface Header {
  rootDirectoryOffset: number;
  rootDirectoryLength: number;
  jsonMetadataOffset: number;
  jsonMetadataLength: number;
  leafDirectoryOffset: number;
  leafDirectoryLength: number;
  tileDataOffset: number;
  tileDataLength: number;
  numAddressedTiles: number;
  numTileEntries: number;
  numTileContents: number;
  clustered: boolean;
  internalCompression: number;
  tileCompression: number;
  tileType: number;
  minZoom: number;
  maxZoom: number;
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
  centerZoom: number;
  centerLon: number;
  centerLat: number;
}

/** One directory entry. runLength 0 marks a pointer to a leaf directory. */
export interface Entry {
  tileId: number;
  offset: number;
  length: number;
  runLength: number;
}

const MAGIC = [0x50, 0x4d, 0x54, 0x69, 0x6c, 0x65, 0x73]; // "PMTiles"

function u64(view: DataView, at: number): number {
  return view.getUint32(at + 4, true) * 2 ** 32 + view.getUint32(at, true);
}

function setU64(view: DataView, at: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`not a safe unsigned integer: ${value}`);
  }
  view.setUint32(at, value % 2 ** 32, true);
  view.setUint32(at + 4, Math.floor(value / 2 ** 32), true);
}

export function readHeader(bytes: Uint8Array): Header {
  if (bytes.length < HEADER_BYTES) throw new Error("header too short");
  for (let i = 0; i < MAGIC.length; i++) {
    if (bytes[i] !== MAGIC[i]) throw new Error("not a PMTiles archive");
  }
  if (bytes[7] !== 3)
    throw new Error(`unsupported PMTiles version ${bytes[7]}`);
  const v = new DataView(bytes.buffer, bytes.byteOffset, HEADER_BYTES);
  return {
    rootDirectoryOffset: u64(v, 8),
    rootDirectoryLength: u64(v, 16),
    jsonMetadataOffset: u64(v, 24),
    jsonMetadataLength: u64(v, 32),
    leafDirectoryOffset: u64(v, 40),
    leafDirectoryLength: u64(v, 48),
    tileDataOffset: u64(v, 56),
    tileDataLength: u64(v, 64),
    numAddressedTiles: u64(v, 72),
    numTileEntries: u64(v, 80),
    numTileContents: u64(v, 88),
    clustered: v.getUint8(96) === 1,
    internalCompression: v.getUint8(97),
    tileCompression: v.getUint8(98),
    tileType: v.getUint8(99),
    minZoom: v.getUint8(100),
    maxZoom: v.getUint8(101),
    minLon: v.getInt32(102, true) / 1e7,
    minLat: v.getInt32(106, true) / 1e7,
    maxLon: v.getInt32(110, true) / 1e7,
    maxLat: v.getInt32(114, true) / 1e7,
    centerZoom: v.getUint8(118),
    centerLon: v.getInt32(119, true) / 1e7,
    centerLat: v.getInt32(123, true) / 1e7,
  };
}

export function writeHeader(h: Header): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES);
  out.set(MAGIC, 0);
  out[7] = 3;
  const v = new DataView(out.buffer);
  setU64(v, 8, h.rootDirectoryOffset);
  setU64(v, 16, h.rootDirectoryLength);
  setU64(v, 24, h.jsonMetadataOffset);
  setU64(v, 32, h.jsonMetadataLength);
  setU64(v, 40, h.leafDirectoryOffset);
  setU64(v, 48, h.leafDirectoryLength);
  setU64(v, 56, h.tileDataOffset);
  setU64(v, 64, h.tileDataLength);
  setU64(v, 72, h.numAddressedTiles);
  setU64(v, 80, h.numTileEntries);
  setU64(v, 88, h.numTileContents);
  v.setUint8(96, h.clustered ? 1 : 0);
  v.setUint8(97, h.internalCompression);
  v.setUint8(98, h.tileCompression);
  v.setUint8(99, h.tileType);
  v.setUint8(100, h.minZoom);
  v.setUint8(101, h.maxZoom);
  v.setInt32(102, Math.round(h.minLon * 1e7), true);
  v.setInt32(106, Math.round(h.minLat * 1e7), true);
  v.setInt32(110, Math.round(h.maxLon * 1e7), true);
  v.setInt32(114, Math.round(h.maxLat * 1e7), true);
  v.setUint8(118, h.centerZoom);
  v.setInt32(119, Math.round(h.centerLon * 1e7), true);
  v.setInt32(123, Math.round(h.centerLat * 1e7), true);
  return out;
}

// ---- varints ---------------------------------------------------------------

class Reader {
  pos = 0;
  private readonly buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }
  varint(): number {
    let result = 0;
    let scale = 1;
    for (;;) {
      if (this.pos >= this.buf.length) throw new Error("truncated directory");
      const b = this.buf[this.pos++]!;
      result += (b & 0x7f) * scale;
      if (b < 0x80) return result;
      scale *= 128;
      if (scale > 2 ** 63) throw new Error("varint too long");
    }
  }
}

class Writer {
  private buf = new Uint8Array(1024);
  length = 0;
  varint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`not a safe unsigned integer: ${value}`);
    }
    if (this.length + 10 > this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf.subarray(0, this.length));
      this.buf = next;
    }
    let v = value;
    while (v >= 0x80) {
      this.buf[this.length++] = (v % 128) | 0x80;
      v = Math.floor(v / 128);
    }
    this.buf[this.length++] = v;
  }
  bytes(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

/** Directory bytes, before internal compression. */
export function serializeDirectory(entries: readonly Entry[]): Uint8Array {
  const w = new Writer();
  w.varint(entries.length);
  let last = 0;
  for (const e of entries) {
    w.varint(e.tileId - last);
    last = e.tileId;
  }
  for (const e of entries) w.varint(e.runLength);
  for (const e of entries) w.varint(e.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const prev = entries[i - 1];
    if (prev && e.offset === prev.offset + prev.length) w.varint(0);
    else w.varint(e.offset + 1);
  }
  return w.bytes();
}

export function deserializeDirectory(bytes: Uint8Array): Entry[] {
  const r = new Reader(bytes);
  const n = r.varint();
  const entries: Entry[] = new Array(n);
  let last = 0;
  for (let i = 0; i < n; i++) {
    last += r.varint();
    entries[i] = { tileId: last, offset: 0, length: 0, runLength: 0 };
  }
  for (let i = 0; i < n; i++) entries[i]!.runLength = r.varint();
  for (let i = 0; i < n; i++) entries[i]!.length = r.varint();
  for (let i = 0; i < n; i++) {
    const v = r.varint();
    const e = entries[i]!;
    if (v === 0 && i > 0) {
      const prev = entries[i - 1]!;
      e.offset = prev.offset + prev.length;
    } else {
      e.offset = v - 1;
    }
  }
  return entries;
}

// ---- compression -------------------------------------------------------------

async function pipe(
  bytes: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

export const gzip = (bytes: Uint8Array): Promise<Uint8Array> =>
  pipe(bytes, new CompressionStream("gzip"));

export const gunzip = (bytes: Uint8Array): Promise<Uint8Array> =>
  pipe(bytes, new DecompressionStream("gzip"));

export async function decompress(
  bytes: Uint8Array,
  compression: number,
): Promise<Uint8Array> {
  if (compression === Compression.Gzip) return gunzip(bytes);
  if (compression === Compression.None) return bytes;
  throw new Error(`unsupported internal compression ${compression}`);
}

export async function compress(
  bytes: Uint8Array,
  compression: number,
): Promise<Uint8Array> {
  if (compression === Compression.Gzip) return gzip(bytes);
  if (compression === Compression.None) return bytes;
  throw new Error(`unsupported internal compression ${compression}`);
}

// ---- tile ids ------------------------------------------------------------------

/** Number of tiles in all zooms below z: the first id of zoom z. */
export const zoomBase = (z: number): number => (4 ** z - 1) / 3;

/** Hilbert position of (x, y) within zoom z, as PMTiles orders tiles. */
export function hilbertIndex(z: number, x: number, y: number): number {
  const n = 2 ** z;
  let d = 0;
  let tx = x;
  let ty = y;
  for (let s = n / 2; s >= 1; s /= 2) {
    const rx = (tx & s) > 0 ? 1 : 0;
    const ry = (ty & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        tx = n - 1 - tx;
        ty = n - 1 - ty;
      }
      const t = tx;
      tx = ty;
      ty = t;
    }
  }
  return d;
}

export function tileId(z: number, x: number, y: number): number {
  return zoomBase(z) + hilbertIndex(z, x, y);
}
