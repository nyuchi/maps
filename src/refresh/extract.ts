import {
  Compression,
  HEADER_BYTES,
  ROOT_LIMIT,
  compress,
  decompress,
  deserializeDirectory,
  readHeader,
  serializeDirectory,
  writeHeader,
  type Entry,
  type Header,
} from "./pmtiles";
import { firstEndingAfter, overlaps, type Intervals } from "./cover";

/**
 * Cut a region out of a large clustered PMTiles archive (the Protomaps planet
 * build) into a new clustered archive in R2, in small resumable pieces so it
 * fits a Workflow: each phase below is one or more Workflow steps, carries
 * only a small JSON state from step to step, and keeps its bulk data in
 * temporary objects in the bucket.
 *
 *   plan     read the source header, root directory and metadata
 *   walk     read the source's leaf directories, keep the entries the region
 *            covers, give each kept tile its offset in the new archive
 *   leaves   write the new leaf directories; build the new root
 *   copy     stream header + root + metadata, then tile data, then leaf
 *            directories into an R2 multipart upload, in equal-size parts
 *
 * The new archive is laid out as header, root, metadata, tile data, leaf
 * directories. Tile data keeps the source's order (by tile id), so it stays
 * clustered, and a tile that is a copy of an earlier one (the planet stores
 * each repeated tile, such as open sea, once) still points at a single copy.
 */

/** Range reads of the source archive. */
export interface Upstream {
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** The bucket, reduced to what the extract needs. */
export interface Store {
  get(
    key: string,
    offset?: number,
    length?: number,
  ): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array): Promise<void>;
  uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
  ): Promise<UploadedPart>;
}

export interface UploadedPart {
  partNumber: number;
  etag: string;
}

export interface Limits {
  /** Bytes per multipart part. R2 needs at least 5 MiB for all but the last. */
  partBytes: number;
  /** Parts written per copy step. */
  partsPerStep: number;
  /** Leaf-directory bytes read per walk step. */
  walkBytesPerStep: number;
  /**
   * Entries kept per walk step (one temporary chunk): the step stops at the
   * first leaf that reaches it. This is what bounds a walk step's memory; a
   * few megabytes of compressed leaves can hold millions of entries.
   */
  entriesPerChunk: number;
  /** Entries handled per leaves step. */
  entriesPerLeafStep: number;
  /** Gap between two source ranges read as one request instead of two. */
  mergeGapBytes: number;
  /** Largest single source read. */
  maxReadBytes: number;
}

/** Sized for a Worker's 128 MB of memory; docs/tiles-refresh.md has the sums. */
export const DEFAULT_LIMITS: Limits = {
  partBytes: 16 * 1024 * 1024,
  partsPerStep: 4,
  walkBytesPerStep: 2 * 1024 * 1024,
  entriesPerChunk: 300_000,
  entriesPerLeafStep: 400_000,
  mergeGapBytes: 256 * 1024,
  maxReadBytes: 16 * 1024 * 1024,
};

// ---- binary helpers ---------------------------------------------------------

const f64 = (bytes: Uint8Array): Float64Array =>
  new Float64Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
const u8 = (a: Float64Array): Uint8Array =>
  new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

/** A growable Float64Array. */
class Floats {
  data: Float64Array;
  length: number;
  /** Starts as a copy of `from`: too long, at times, to spread into push(). */
  constructor(from: Float64Array = new Float64Array(0)) {
    this.data = new Float64Array(Math.max(1024, from.length));
    this.data.set(from);
    this.length = from.length;
  }
  push(...values: number[]): void {
    if (this.length + values.length > this.data.length) {
      const next = new Float64Array(
        Math.max(this.data.length * 2, this.length + values.length),
      );
      next.set(this.data.subarray(0, this.length));
      this.data = next;
    }
    for (const v of values) this.data[this.length++] = v;
  }
  view(): Float64Array {
    return this.data.subarray(0, this.length);
  }
}

async function need(store: Store, key: string): Promise<Uint8Array> {
  const bytes = await store.get(key);
  if (!bytes) throw new Error(`missing temporary object ${key}`);
  return bytes;
}

// ---- plan ---------------------------------------------------------------------

export interface Plan {
  tmp: string;
  source: Header;
  /** Number of root entries (kept in `${tmp}root.bin`). */
  rootEntries: number;
  metadataBytes: number;
}

/**
 * Read the source header, root and metadata; store the root entries, the
 * metadata and the cover in temporary objects.
 */
export async function plan(
  up: Upstream,
  store: Store,
  tmp: string,
  cover: Intervals,
): Promise<Plan> {
  const head = await up.read(0, 16_384);
  const source = readHeader(head);
  if (!source.clustered) throw new Error("source archive is not clustered");
  const rootRaw =
    source.rootDirectoryOffset + source.rootDirectoryLength <= head.length
      ? head.subarray(
          source.rootDirectoryOffset,
          source.rootDirectoryOffset + source.rootDirectoryLength,
        )
      : await up.read(source.rootDirectoryOffset, source.rootDirectoryLength);
  const root = deserializeDirectory(
    await decompress(rootRaw, source.internalCompression),
  );
  const flat = new Float64Array(root.length * 4);
  root.forEach((e, i) =>
    flat.set([e.tileId, e.offset, e.length, e.runLength], i * 4),
  );
  const metadata = await up.read(
    source.jsonMetadataOffset,
    source.jsonMetadataLength,
  );
  await store.put(`${tmp}root.bin`, u8(flat));
  await store.put(`${tmp}metadata.bin`, metadata);
  await store.put(`${tmp}cover.bin`, u8(cover));
  await store.put(`${tmp}ranges-0.bin`, u8(new Float64Array([0, 0])));
  return {
    tmp,
    source,
    rootEntries: root.length,
    metadataBytes: metadata.length,
  };
}

// ---- walk ---------------------------------------------------------------------

export interface WalkState {
  /** Next root entry to look at. */
  rootIndex: number;
  /** Chunks written so far; the next one is number `chunks.length`. */
  chunks: Array<{ entries: number; planItems: number; bytes: number }>;
  /** End of the furthest source byte copied so far. */
  maxSrcEnd: number;
  /** Bytes of tile data in the new archive so far. */
  dstEnd: number;
  addressed: number;
  contents: number;
  done: boolean;
}

export const startWalk = (): WalkState => ({
  rootIndex: 0,
  chunks: [],
  maxSrcEnd: 0,
  dstEnd: 0,
  addressed: 0,
  contents: 0,
  done: false,
});

/**
 * Offsets in the new archive. `ranges` maps each span of source bytes copied
 * in order to where it went ([src, dst, length] triples, ascending by src);
 * `extras` holds the few repeated tiles whose first copy in the source lies
 * outside the region and was copied when first referenced.
 */
class Offsets {
  ranges: Floats;
  extras: Map<number, number>;
  plan = new Floats(); // [src, length] pairs, in the order of the new archive
  private readonly s: WalkState;
  constructor(s: WalkState, saved: Float64Array) {
    this.s = s;
    const nRanges = saved[0]!;
    const nExtras = saved[1]!;
    this.ranges = new Floats(saved.subarray(2, 2 + nRanges * 3));
    this.extras = new Map();
    for (let i = 0; i < nExtras; i++) {
      const at = 2 + nRanges * 3 + i * 2;
      this.extras.set(saved[at]!, saved[at + 1]!);
    }
  }

  private copy(src: number, len: number): number {
    const dst = this.s.dstEnd;
    const p = this.plan;
    const last = p.length - 2;
    if (last >= 0 && p.data[last]! + p.data[last + 1]! === src) {
      p.data[last + 1]! += len;
    } else {
      p.push(src, len);
    }
    this.s.dstEnd += len;
    this.s.contents++;
    return dst;
  }

  assign(src: number, len: number): number {
    if (src >= this.s.maxSrcEnd) {
      const r = this.ranges;
      const last = r.length - 3;
      const dst = this.copy(src, len);
      if (
        last >= 0 &&
        r.data[last]! + r.data[last + 2]! === src &&
        r.data[last + 1]! + r.data[last + 2]! === dst
      ) {
        r.data[last + 2]! += len;
      } else {
        r.push(src, dst, len);
      }
      this.s.maxSrcEnd = src + len;
      return dst;
    }
    // A repeated tile: find its first copy.
    const r = this.ranges.data;
    let lo = 0;
    let hi = this.ranges.length / 3;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (r[mid * 3]! + r[mid * 3 + 2]! <= src) lo = mid + 1;
      else hi = mid;
    }
    if (lo < this.ranges.length / 3 && r[lo * 3]! <= src) {
      return r[lo * 3 + 1]! + (src - r[lo * 3]!);
    }
    const seen = this.extras.get(src);
    if (seen !== undefined) return seen;
    const dst = this.copy(src, len);
    this.extras.set(src, dst);
    return dst;
  }

  saved(): Float64Array {
    const nRanges = this.ranges.length / 3;
    const out = new Float64Array(2 + nRanges * 3 + this.extras.size * 2);
    out[0] = nRanges;
    out[1] = this.extras.size;
    out.set(this.ranges.view(), 2);
    let at = 2 + nRanges * 3;
    for (const [src, dst] of this.extras) {
      out[at++] = src;
      out[at++] = dst;
    }
    return out;
  }
}

/** One walk step: reads leaf directories until the step's budget is spent. */
export async function walk(
  up: Upstream,
  store: Store,
  p: Plan,
  state: WalkState,
  limits: Limits = DEFAULT_LIMITS,
): Promise<WalkState> {
  const s: WalkState = { ...state, chunks: [...state.chunks] };
  const k = s.chunks.length;
  const cover = f64(await need(store, `${p.tmp}cover.bin`));
  const root = f64(await need(store, `${p.tmp}root.bin`));
  const offsets = new Offsets(
    s,
    f64(await need(store, `${p.tmp}ranges-${k}.bin`)),
  );
  const out = new Floats(); // [tileId, offset, length, runLength]
  const src = p.source;

  const keep = (e: Entry): void => {
    const end = e.tileId + e.runLength;
    let i = firstEndingAfter(cover, e.tileId);
    let dst = -1;
    for (; i < cover.length / 2 && cover[2 * i]! < end; i++) {
      const a = Math.max(e.tileId, cover[2 * i]!);
      const b = Math.min(end, cover[2 * i + 1]!);
      if (b <= a) continue;
      if (dst < 0) dst = offsets.assign(e.offset, e.length);
      s.addressed += b - a;
      const n = out.length - 4;
      const d = out.data;
      if (n >= 0 && d[n + 1] === dst && d[n]! + d[n + 3]! === a) {
        d[n + 3]! += b - a; // continues the previous run
      } else {
        out.push(a, dst, e.length, b - a);
      }
    }
  };

  const readLeaf = async (offset: number, length: number): Promise<Entry[]> =>
    deserializeDirectory(
      await decompress(
        await up.read(src.leafDirectoryOffset + offset, length),
        src.internalCompression,
      ),
    );

  const handle = async (entries: Entry[], end: number): Promise<void> => {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      const next = i + 1 < entries.length ? entries[i + 1]!.tileId : end;
      if (e.runLength > 0) keep(e);
      else if (overlaps(cover, e.tileId, next)) {
        await handle(await readLeaf(e.offset, e.length), next);
      }
    }
  };

  const rootAt = (i: number): Entry => ({
    tileId: root[i * 4]!,
    offset: root[i * 4 + 1]!,
    length: root[i * 4 + 2]!,
    runLength: root[i * 4 + 3]!,
  });
  const nRoot = p.rootEntries;
  const endOf = (i: number): number =>
    i + 1 < nRoot ? root[(i + 1) * 4]! : Number.MAX_SAFE_INTEGER;

  let readBytes = 0;
  while (
    s.rootIndex < nRoot &&
    readBytes < limits.walkBytesPerStep &&
    out.length / 4 < limits.entriesPerChunk
  ) {
    const e = rootAt(s.rootIndex);
    if (e.runLength > 0) {
      keep(e);
      s.rootIndex++;
      continue;
    }
    if (!overlaps(cover, e.tileId, endOf(s.rootIndex))) {
      s.rootIndex++;
      continue;
    }
    // Read this leaf and the wanted leaves stored right after it in one go.
    const batch = [s.rootIndex];
    let bytes = e.length;
    for (let j = s.rootIndex + 1; j < nRoot; j++) {
      const f = rootAt(j);
      const prev = rootAt(batch[batch.length - 1]!);
      if (f.runLength > 0 || f.offset !== prev.offset + prev.length) break;
      if (bytes + f.length > limits.walkBytesPerStep - readBytes) break;
      if (!overlaps(cover, f.tileId, endOf(j))) break;
      batch.push(j);
      bytes += f.length;
    }
    const block = await up.read(src.leafDirectoryOffset + e.offset, bytes);
    readBytes += bytes;
    for (const j of batch) {
      const f = rootAt(j);
      const raw = block.subarray(
        f.offset - e.offset,
        f.offset - e.offset + f.length,
      );
      const leaf = deserializeDirectory(
        await decompress(raw, src.internalCompression),
      );
      await handle(leaf, endOf(j));
      s.rootIndex = j + 1;
      // Full: the next step reads the rest of this block again.
      if (out.length / 4 >= limits.entriesPerChunk) break;
    }
  }

  const items = offsets.plan.view();
  let planBytes = 0;
  for (let i = 1; i < items.length; i += 2) planBytes += items[i]!;
  await store.put(`${p.tmp}entries-${k}.bin`, u8(out.view()));
  await store.put(`${p.tmp}plan-${k}.bin`, u8(items));
  await store.put(`${p.tmp}ranges-${k + 1}.bin`, u8(offsets.saved()));
  s.chunks.push({
    entries: out.length / 4,
    planItems: items.length / 2,
    bytes: planBytes,
  });
  s.done = s.rootIndex >= nRoot;
  return s;
}

// ---- leaves -------------------------------------------------------------------

export const totalEntries = (w: WalkState): number =>
  w.chunks.reduce((n, c) => n + c.entries, 0);

/** Entries [from, to) of the new archive, read from the chunks. */
export async function readEntries(
  store: Store,
  tmp: string,
  w: WalkState,
  from: number,
  to: number,
): Promise<Float64Array> {
  const out = new Float64Array((to - from) * 4);
  let base = 0;
  let at = 0;
  for (let k = 0; k < w.chunks.length && base < to; k++) {
    const n = w.chunks[k]!.entries;
    const a = Math.max(from, base);
    const b = Math.min(to, base + n);
    if (b > a) {
      const bytes = await store.get(
        `${tmp}entries-${k}.bin`,
        (a - base) * 32,
        (b - a) * 32,
      );
      if (!bytes) throw new Error(`missing temporary object entries-${k}`);
      out.set(f64(bytes), at);
      at += (b - a) * 4;
    }
    base += n;
  }
  return out;
}

const toEntries = (flat: Float64Array): Entry[] => {
  const out: Entry[] = new Array(flat.length / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = {
      tileId: flat[i * 4]!,
      offset: flat[i * 4 + 1]!,
      length: flat[i * 4 + 2]!,
      runLength: flat[i * 4 + 3]!,
    };
  }
  return out;
};

/** Entries per leaf: enough that the root (one entry per leaf) stays small. */
export const leafSizeFor = (entries: number): number =>
  Math.max(4096, Math.ceil(entries / 2000));

export interface LeafStep {
  /** Temporary object holding these leaves, back to back. */
  key: string;
  bytes: number;
  /** One root entry per leaf, offsets relative to this step's object. */
  leaves: Array<[tileId: number, length: number]>;
}

/** Write the leaves for entries [from, to); from is a multiple of leafSize. */
export async function leaves(
  store: Store,
  p: Plan,
  w: WalkState,
  leafSize: number,
  from: number,
  to: number,
  name: string,
): Promise<LeafStep> {
  const flat = await readEntries(store, p.tmp, w, from, to);
  const parts: Uint8Array[] = [];
  const out: LeafStep["leaves"] = [];
  let bytes = 0;
  for (let i = 0; i < to - from; i += leafSize) {
    const group = toEntries(
      flat.subarray(i * 4, Math.min(to - from, i + leafSize) * 4),
    );
    const leaf = await compress(
      serializeDirectory(group),
      p.source.internalCompression,
    );
    parts.push(leaf);
    out.push([group[0]!.tileId, leaf.length]);
    bytes += leaf.length;
  }
  const blob = new Uint8Array(bytes);
  let at = 0;
  for (const part of parts) {
    blob.set(part, at);
    at += part.length;
  }
  const key = `${p.tmp}leaves-${leafSize}-${name}.bin`;
  await store.put(key, blob);
  return { key, bytes, leaves: out };
}

/**
 * The root directory: every entry itself when they fit, else one entry per
 * leaf. Null when the root is too large for this leaf size (use a bigger one).
 */
export async function buildRoot(
  store: Store,
  p: Plan,
  w: WalkState,
  steps: LeafStep[] | null,
): Promise<Uint8Array | null> {
  let entries: Entry[];
  if (steps === null) {
    entries = toEntries(await readEntries(store, p.tmp, w, 0, totalEntries(w)));
  } else {
    entries = [];
    let offset = 0;
    for (const s of steps) {
      for (const [tileId, length] of s.leaves) {
        entries.push({ tileId, offset, length, runLength: 0 });
        offset += length;
      }
    }
  }
  const root = await compress(
    serializeDirectory(entries),
    p.source.internalCompression,
  );
  return root.length <= ROOT_LIMIT ? root : null;
}

// ---- header and layout ----------------------------------------------------------

export interface Layout {
  /** Temporary object holding header + root + metadata. */
  prefixKey: string;
  prefixBytes: number;
  header: Header;
  /** The segments of the new archive, in order. */
  segments: Segment[];
  /** Where tile data starts in the source: plan items are relative to it. */
  sourceTileData: number;
  totalBytes: number;
}

export type Segment =
  | { kind: "temp"; key: string; bytes: number }
  | { kind: "plan"; key: string; items: number; bytes: number };

export interface ArchiveInfo {
  minZoom: number;
  maxZoom: number;
  bounds: [number, number, number, number];
  center: [number, number, number];
}

export async function layout(
  store: Store,
  p: Plan,
  w: WalkState,
  root: Uint8Array,
  steps: LeafStep[] | null,
  info: ArchiveInfo,
): Promise<Layout> {
  const metadata = await need(store, `${p.tmp}metadata.bin`);
  const leafBytes = steps ? steps.reduce((n, s) => n + s.bytes, 0) : 0;
  const tileDataOffset = HEADER_BYTES + root.length + metadata.length;
  const header: Header = {
    rootDirectoryOffset: HEADER_BYTES,
    rootDirectoryLength: root.length,
    jsonMetadataOffset: HEADER_BYTES + root.length,
    jsonMetadataLength: metadata.length,
    tileDataOffset,
    tileDataLength: w.dstEnd,
    leafDirectoryOffset: tileDataOffset + w.dstEnd,
    leafDirectoryLength: leafBytes,
    numAddressedTiles: w.addressed,
    numTileEntries: totalEntries(w),
    numTileContents: w.contents,
    clustered: true,
    internalCompression: p.source.internalCompression,
    tileCompression: p.source.tileCompression,
    tileType: p.source.tileType,
    minZoom: info.minZoom,
    maxZoom: info.maxZoom,
    minLon: info.bounds[0],
    minLat: info.bounds[1],
    maxLon: info.bounds[2],
    maxLat: info.bounds[3],
    centerZoom: info.center[2],
    centerLon: info.center[0],
    centerLat: info.center[1],
  };
  const prefix = new Uint8Array(tileDataOffset);
  prefix.set(writeHeader(header), 0);
  prefix.set(root, HEADER_BYTES);
  prefix.set(metadata, HEADER_BYTES + root.length);
  const prefixKey = `${p.tmp}prefix.bin`;
  await store.put(prefixKey, prefix);

  const segments: Segment[] = [
    { kind: "temp", key: prefixKey, bytes: prefix.length },
  ];
  w.chunks.forEach((c, k) => {
    if (c.planItems > 0) {
      segments.push({
        kind: "plan",
        key: `${p.tmp}plan-${k}.bin`,
        items: c.planItems,
        bytes: c.bytes,
      });
    }
  });
  for (const s of steps ?? []) {
    if (s.bytes > 0)
      segments.push({ kind: "temp", key: s.key, bytes: s.bytes });
  }
  const totalBytes = segments.reduce((n, s) => n + s.bytes, 0);
  return {
    prefixKey,
    prefixBytes: prefix.length,
    header,
    segments,
    totalBytes,
    sourceTileData: p.source.tileDataOffset,
  };
}

// ---- copy -----------------------------------------------------------------------

export interface CopyState {
  segment: number;
  /** Item within a plan segment (always 0 for a temp segment). */
  item: number;
  /** Bytes already copied from that item. */
  offset: number;
  nextPart: number;
  done: boolean;
}

export const startCopy = (): CopyState => ({
  segment: 0,
  item: 0,
  offset: 0,
  nextPart: 1,
  done: false,
});

/** One copy step: up to limits.partsPerStep parts. */
export async function copy(
  up: Upstream,
  store: Store,
  l: Layout,
  outKey: string,
  uploadId: string,
  state: CopyState,
  limits: Limits = DEFAULT_LIMITS,
): Promise<{ state: CopyState; parts: UploadedPart[] }> {
  const s = { ...state };
  const parts: UploadedPart[] = [];
  let buf = new Uint8Array(limits.partBytes);
  let fill = 0;
  let planItems: Float64Array | null = null;
  let planSegment = -1;

  const flush = async (): Promise<void> => {
    parts.push(
      await store.uploadPart(
        outKey,
        uploadId,
        s.nextPart++,
        buf.subarray(0, fill),
      ),
    );
    buf = new Uint8Array(limits.partBytes);
    fill = 0;
  };
  const append = async (bytes: Uint8Array): Promise<void> => {
    let at = 0;
    while (at < bytes.length) {
      const n = Math.min(bytes.length - at, buf.length - fill);
      buf.set(bytes.subarray(at, at + n), fill);
      fill += n;
      at += n;
      if (fill === buf.length) await flush();
    }
  };

  while (parts.length < limits.partsPerStep && s.segment < l.segments.length) {
    const seg = l.segments[s.segment]!;
    // Bytes still wanted in this step.
    const room = (limits.partsPerStep - parts.length) * limits.partBytes - fill;
    if (seg.kind === "temp") {
      const n = Math.min(seg.bytes - s.offset, room, limits.maxReadBytes);
      const bytes = await store.get(seg.key, s.offset, n);
      if (!bytes || bytes.length !== n)
        throw new Error(`short read of ${seg.key}`);
      await append(bytes);
      s.offset += n;
      if (s.offset >= seg.bytes) {
        s.segment++;
        s.offset = 0;
      }
      continue;
    }
    if (planSegment !== s.segment) {
      planItems = f64(await need(store, seg.key));
      planSegment = s.segment;
    }
    const items = planItems!;
    // Gather items that can be read in one request.
    const start = items[s.item * 2]! + s.offset;
    let end = start;
    const take: Array<[number, number]> = []; // [src, length] within the read
    let budget = Math.min(room, limits.maxReadBytes);
    let i = s.item;
    let off = s.offset;
    while (i < seg.items && budget > 0) {
      const src = items[i * 2]! + off;
      const len = Math.min(items[i * 2 + 1]! - off, budget);
      if (take.length > 0 && (src < end || src - end > limits.mergeGapBytes))
        break;
      if (take.length > 0 && src + len - start > limits.maxReadBytes) break;
      take.push([src, len]);
      end = src + len;
      budget -= len;
      if (off + len < items[i * 2 + 1]!) {
        off += len;
        break;
      }
      i++;
      off = 0;
    }
    const block = await up.read(l.sourceTileData + start, end - start);
    if (block.length !== end - start)
      throw new Error("short read of the source");
    for (const [src, len] of take)
      await append(block.subarray(src - start, src - start + len));
    s.item = i;
    s.offset = off;
    if (s.item >= seg.items) {
      s.segment++;
      s.item = 0;
      s.offset = 0;
    }
  }
  if (s.segment >= l.segments.length) {
    if (fill > 0) await flush();
    s.done = true;
  }
  return { state: s, parts };
}

// ---- reading tiles back -----------------------------------------------------------

/** Read one tile from an archive through range reads; null when absent. */
export async function readTile(
  read: (offset: number, length: number) => Promise<Uint8Array>,
  header: Header,
  id: number,
): Promise<Uint8Array | null> {
  let dirOffset = header.rootDirectoryOffset;
  let dirLength = header.rootDirectoryLength;
  for (let depth = 0; depth < 4; depth++) {
    const dir = deserializeDirectory(
      await decompress(
        await read(dirOffset, dirLength),
        header.internalCompression,
      ),
    );
    let lo = 0;
    let hi = dir.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (dir[mid]!.tileId <= id) lo = mid + 1;
      else hi = mid - 1;
    }
    const e = dir[hi];
    if (!e) return null;
    if (e.runLength === 0) {
      dirOffset = header.leafDirectoryOffset + e.offset;
      dirLength = e.length;
      continue;
    }
    if (id - e.tileId >= e.runLength) return null;
    return read(header.tileDataOffset + e.offset, e.length);
  }
  throw new Error("directory too deep");
}

export { Compression };
