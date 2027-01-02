// Builds the objects the parity harness needs in a local R2 bucket: a primary
// PMTiles archive, a region archive, the manifest, fonts and sprites. Written
// by this independent JavaScript writer (not the Rust one), so the Rust
// reader is checked against bytes it did not produce.
//
//   node scripts/parity/fixtures.mjs <outdir>
//
// then upload with `scripts/parity/run.sh`.

import { gzipSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { zxyToTileId } from "pmtiles";

const out = process.argv[2];
if (!out) throw new Error("usage: fixtures.mjs <outdir>");

function varint(n, bytes) {
  while (n >= 0x80) {
    bytes.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  bytes.push(n);
}

function directory(entries) {
  // entries: {id, offset, length, run}
  const b = [];
  varint(entries.length, b);
  let last = 0;
  for (const e of entries) {
    varint(e.id - last, b);
    last = e.id;
  }
  for (const e of entries) varint(e.run, b);
  for (const e of entries) varint(e.length, b);
  entries.forEach((e, i) => {
    const prev = entries[i - 1];
    varint(
      i > 0 && e.offset === prev.offset + prev.length ? 0 : e.offset + 1,
      b,
    );
  });
  return Uint8Array.from(b);
}

function build(tiles, o) {
  const sorted = tiles
    .map((t) => ({ ...t, id: zxyToTileId(t.z, t.x, t.y) }))
    .sort((a, b) => a.id - b.id);
  let off = 0;
  const entries = sorted.map((t) => {
    const e = { id: t.id, offset: off, length: t.data.length, run: 1 };
    off += t.data.length;
    return e;
  });
  const dir = directory(entries);
  let root, leaf;
  if (o.leaf) {
    const lf = gzipSync(dir);
    leaf = lf;
    root = gzipSync(
      directory([{ id: sorted[0].id, offset: 0, length: lf.length, run: 0 }]),
    );
  } else {
    root = gzipSync(dir);
    leaf = new Uint8Array(0);
  }
  const meta = gzipSync(Buffer.from(JSON.stringify(o.metadata)));
  const data = Buffer.concat(sorted.map((t) => Buffer.from(t.data)));
  const rootOffset = 127;
  const metaOffset = rootOffset + root.length;
  const leafOffset = metaOffset + meta.length;
  const dataOffset = leafOffset + leaf.length;
  const buf = Buffer.alloc(dataOffset + data.length);
  buf.write("PMTiles", 0);
  buf[7] = 3;
  const u64 = (p, v) => {
    buf.writeUInt32LE(v >>> 0, p);
    buf.writeUInt32LE(Math.floor(v / 2 ** 32), p + 4);
  };
  u64(8, rootOffset);
  u64(16, root.length);
  u64(24, metaOffset);
  u64(32, meta.length);
  u64(40, leafOffset);
  u64(48, leaf.length);
  u64(56, dataOffset);
  u64(64, data.length);
  u64(72, sorted.length);
  u64(80, sorted.length);
  u64(88, sorted.length);
  buf[96] = 1;
  buf[97] = 2;
  buf[98] = o.tileCompression ?? 2;
  buf[99] = o.tileType ?? 1;
  buf[100] = o.minZoom;
  buf[101] = o.maxZoom;
  o.bounds.forEach((v, i) =>
    buf.writeInt32LE(Math.round(v * 1e7), 102 + i * 4),
  );
  buf[118] = o.center[2];
  buf.writeInt32LE(Math.round(o.center[0] * 1e7), 119);
  buf.writeInt32LE(Math.round(o.center[1] * 1e7), 123);
  Buffer.from(root).copy(buf, rootOffset);
  Buffer.from(meta).copy(buf, metaOffset);
  Buffer.from(leaf).copy(buf, leafOffset);
  data.copy(buf, dataOffset);
  return buf;
}

const mvt = (label) => gzipSync(Buffer.from(`fake-mvt:${label}`));
const metadata = {
  vector_layers: [
    {
      id: "boundaries",
      fields: { kind: "String", disputed: "Boolean" },
      minzoom: 0,
      maxzoom: 15,
    },
    { id: "water", fields: {}, minzoom: 0, maxzoom: 15 },
  ],
  name: "fixture",
};

// Primary: Zimbabwe-ish bounds. Cell 6/37/36 holds lon 31, lat -17.8.
const primaryTiles = [
  [0, 0, 0],
  [1, 1, 1],
  [2, 2, 2],
  [3, 4, 4],
  [4, 9, 9],
  [5, 18, 18],
  [6, 37, 36],
  [7, 74, 72],
  [8, 148, 144],
  [8, 149, 145],
  [9, 297, 289],
  [10, 594, 578],
  [12, 2376, 2312],
  [14, 9505, 9250],
].map(([z, x, y]) => ({ z, x, y, data: mvt(`primary/${z}/${x}/${y}`) }));
const files = {
  "tiles/nyuchi-maps.pmtiles": build(primaryTiles, {
    leaf: true,
    minZoom: 0,
    maxZoom: 14,
    bounds: [25.2, -22.45, 33.1, -15.55],
    center: [31.05, -17.83, 5],
    metadata,
  }),
};

// The pointer the weekly refresh writes, naming the same archive.
files["tiles/current.json"] = Buffer.from(
  JSON.stringify({
    key: "tiles/nyuchi-maps.pmtiles",
    version: "b20261227-parity",
    build: "20261227",
  }),
);

// The satellite source: stored WebP, no tile compression.
files["tiles/satellite/2021-1.pmtiles"] = build(
  [
    [0, 0, 0],
    [1, 1, 1],
  ].map(([z, x, y]) => ({
    z,
    x,
    y,
    data: Buffer.from(`fake-webp:${z}/${x}/${y}`),
  })),
  {
    leaf: false,
    tileType: 4,
    tileCompression: 1,
    minZoom: 0,
    maxZoom: 14,
    bounds: [25.2, -22.45, 33.1, -15.55],
    center: [31.05, -17.83, 6],
    metadata: { name: "satellite fixture" },
  },
);

// A region for cell 6/33/34 (west of Angola): 12.. 14 deep, bounds inside the cell.
const cellW = (33 / 64) * 360 - 180,
  cellE = (34 / 64) * 360 - 180;
const regionTiles = [
  [6, 33, 34],
  [7, 66, 68],
  [8, 132, 136],
  [9, 264, 272],
  [10, 528, 544],
  [12, 2112, 2176],
  [14, 8448, 8704],
].map(([z, x, y]) => ({ z, x, y, data: mvt(`region/${z}/${x}/${y}`) }));
files["tiles/regions/6-33-34-b1.pmtiles"] = build(regionTiles, {
  leaf: false,
  minZoom: 6,
  maxZoom: 14,
  bounds: [cellW + 0.1, -16.4, cellE - 0.1, -11.4],
  center: [8, -14, 8],
  metadata,
});
// A second region the builder "uploads" for cell 6/10/10 (the scenario completes it).
const lat = (y) =>
  (Math.atan(Math.sinh(Math.PI - (2 * Math.PI * y) / 64)) * 180) / Math.PI;
const w10 = (10 / 64) * 360 - 180,
  e10 = (11 / 64) * 360 - 180;
const r10 = [
  [6, 10, 10],
  [7, 20, 20],
  [8, 40, 40],
  [10, 160, 160],
  [12, 640, 640],
  [14, 10240, 10240],
].map(([z, x, y]) => ({ z, x, y, data: mvt(`region2/${z}/${x}/${y}`) }));
files["tiles/regions/6-10-10-b2.pmtiles"] = build(r10, {
  leaf: false,
  minZoom: 6,
  maxZoom: 14,
  bounds: [w10 + 0.1, lat(11) + 0.1, e10 - 0.1, lat(10) - 0.1],
  center: [(w10 + e10) / 2, lat(10.5), 8],
  metadata,
});
files["tiles/regions.json"] = Buffer.from(
  JSON.stringify(
    {
      version: 1,
      grid_zoom: 6,
      updated: "2026-12-04T00:00:00.000Z",
      upstream: { url: "https://planet.example.test/p.pmtiles", build: "b1" },
      regions: [
        {
          cell: "6/33/34",
          key: "tiles/regions/6-33-34-b1.pmtiles",
          build: "b1",
          bytes: files["tiles/regions/6-33-34-b1.pmtiles"].length,
          maxzoom: 14,
          built: "2026-12-04T00:00:00.000Z",
        },
      ],
    },
    null,
    2,
  ),
);

// Glyphs and sprites.
files["fonts/Noto Sans Regular/0-255.pbf"] = Buffer.from(
  "pbf:Noto Sans Regular:0-255",
);
files["fonts/Noto Sans Regular/256-511.pbf"] = Buffer.from(
  "pbf:Noto Sans Regular:256-511",
);
files["fonts/Noto Sans Italic/0-255.pbf"] = Buffer.from(
  "pbf:Noto Sans Italic:0-255",
);
files["sprites/light.json"] = Buffer.from(
  '{"marker":{"x":0,"y":0,"width":16,"height":16,"pixelRatio":1}}',
);
files["sprites/light.png"] = Buffer.from("89504e470d0a1a0a", "hex");
files["sprites/light@2x.json"] = Buffer.from(
  '{"marker":{"x":0,"y":0,"width":32,"height":32,"pixelRatio":2}}',
);
files["sprites/light@2x.png"] = Buffer.from("89504e470d0a1a0a00", "hex");
files["sprites/dark.json"] = Buffer.from(
  '{"marker":{"x":0,"y":0,"width":16,"height":16,"pixelRatio":1}}',
);

for (const [key, data] of Object.entries(files)) {
  const p = join(out, key);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
}
console.log(`wrote ${Object.keys(files).length} objects to ${out}`);
