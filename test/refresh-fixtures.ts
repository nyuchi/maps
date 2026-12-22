import {
  HEADER_BYTES,
  compress,
  serializeDirectory,
  writeHeader,
  type Entry,
  type Header,
} from "../src/refresh/pmtiles";
import type { Store, Upstream, UploadedPart } from "../src/refresh/extract";

/**
 * A clustered PMTiles archive built in memory, laid out as the planet build
 * is: header, root, metadata, leaf directories, tile data. Identical tiles
 * share one copy, and consecutive ids with the same copy become one run, as
 * in the planet build. A small leaf size forces leaf directories.
 */
export async function buildArchive(
  tiles: Map<number, Uint8Array>,
  opts: { leafSize?: number; metadata?: object; maxZoom?: number } = {},
): Promise<Uint8Array> {
  const ids = [...tiles.keys()].sort((a, b) => a - b);
  const seen = new Map<string, number>();
  const entries: Entry[] = [];
  const data: Uint8Array[] = [];
  let dataBytes = 0;
  let contents = 0;
  for (const id of ids) {
    const t = tiles.get(id)!;
    const key = Array.from(t).join(",");
    let offset = seen.get(key);
    if (offset === undefined) {
      offset = dataBytes;
      seen.set(key, offset);
      data.push(t);
      dataBytes += t.length;
      contents++;
    }
    const last = entries[entries.length - 1];
    if (last && last.offset === offset && last.tileId + last.runLength === id) {
      last.runLength++;
    } else {
      entries.push({ tileId: id, offset, length: t.length, runLength: 1 });
    }
  }
  const leafSize = opts.leafSize ?? 8;
  const leafBlobs: Uint8Array[] = [];
  const rootEntries: Entry[] = [];
  let leafBytes = 0;
  for (let i = 0; i < entries.length; i += leafSize) {
    const group = entries.slice(i, i + leafSize);
    const leaf = await compress(serializeDirectory(group), 2);
    rootEntries.push({
      tileId: group[0]!.tileId,
      offset: leafBytes,
      length: leaf.length,
      runLength: 0,
    });
    leafBlobs.push(leaf);
    leafBytes += leaf.length;
  }
  const root = await compress(serializeDirectory(rootEntries), 2);
  const metadata = await compress(
    new TextEncoder().encode(
      JSON.stringify(opts.metadata ?? { name: "fixture" }),
    ),
    2,
  );
  const leafOffset = HEADER_BYTES + root.length + metadata.length;
  const header: Header = {
    rootDirectoryOffset: HEADER_BYTES,
    rootDirectoryLength: root.length,
    jsonMetadataOffset: HEADER_BYTES + root.length,
    jsonMetadataLength: metadata.length,
    leafDirectoryOffset: leafOffset,
    leafDirectoryLength: leafBytes,
    tileDataOffset: leafOffset + leafBytes,
    tileDataLength: dataBytes,
    numAddressedTiles: ids.length,
    numTileEntries: entries.length,
    numTileContents: contents,
    clustered: true,
    internalCompression: 2,
    tileCompression: 2,
    tileType: 1,
    minZoom: 0,
    maxZoom: opts.maxZoom ?? 14,
    minLon: -180,
    minLat: -85,
    maxLon: 180,
    maxLat: 85,
    centerZoom: 0,
    centerLon: 0,
    centerLat: 0,
  };
  return concat([writeHeader(header), root, metadata, ...leafBlobs, ...data]);
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export class MemUpstream implements Upstream {
  reads = 0;
  bytesRead = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    // Like an HTTP range read: a range running past the end is cut short.
    if (offset < 0 || offset >= this.bytes.length) {
      throw new Error(`read past the end: ${offset}+${length}`);
    }
    this.reads++;
    this.bytesRead += length;
    return this.bytes.slice(offset, offset + length);
  }
}

export class MemStore implements Store {
  objects = new Map<string, Uint8Array>();
  uploads = new Map<string, Map<number, Uint8Array>>();
  async get(
    key: string,
    offset?: number,
    length?: number,
  ): Promise<Uint8Array | null> {
    const b = this.objects.get(key);
    if (!b) return null;
    if (offset === undefined) return b.slice();
    return b.slice(offset, offset + (length ?? b.length - offset));
  }
  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, bytes.slice());
  }
  async uploadPart(
    key: string,
    uploadId: string,
    n: number,
    bytes: Uint8Array,
  ): Promise<UploadedPart> {
    const id = `${key}|${uploadId}`;
    if (!this.uploads.has(id)) this.uploads.set(id, new Map());
    this.uploads.get(id)!.set(n, bytes.slice());
    return { partNumber: n, etag: `p${n}` };
  }
  complete(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
    partBytes: number,
  ): void {
    const got = this.uploads.get(`${key}|${uploadId}`)!;
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    sorted.forEach((p, i) => {
      if (p.partNumber !== i + 1)
        throw new Error("part numbers not contiguous");
      const len = got.get(p.partNumber)!.length;
      if (i < sorted.length - 1 && len !== partBytes)
        throw new Error(`part ${p.partNumber} has ${len} bytes`);
    });
    this.objects.set(key, concat(sorted.map((p) => got.get(p.partNumber)!)));
  }
}
