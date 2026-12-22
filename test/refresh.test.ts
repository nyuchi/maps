import { zxyToTileId } from "pmtiles";
import { describe, expect, it } from "vitest";
import regionsText from "../scripts/extract-regions.geojson";
import {
  bboxOf,
  bboxRing,
  count,
  cover,
  overlaps,
  ringsOf,
} from "../src/refresh/cover";
import {
  plan,
  readTile,
  startWalk,
  totalEntries,
  walk,
  type Limits,
} from "../src/refresh/extract";
import {
  deserializeDirectory,
  readHeader,
  serializeDirectory,
  tileId,
  writeHeader,
} from "../src/refresh/pmtiles";
import {
  checkArchive,
  cleanupPlan,
  nextPointer,
  pickBuild,
  rollbackPointer,
  sampleTiles,
  servesArchive,
  tileOf,
  WORLD_ZOOM,
} from "../src/refresh/policy";
import {
  ExtractRefused,
  runExtract,
  type StepRunner,
} from "../src/refresh/run";
import { cellBbox } from "../src/regions/grid";
import { startRegionBuild } from "../src/regions/demand";
import { StubBucket, call, makeCtx, makeEnv } from "./helpers";
import { MemStore, MemUpstream, buildArchive } from "./refresh-fixtures";

const MZ = 7;

/** A world of tiles z0..MZ: some absent, many repeated, the rest unique. */
function world(): Map<number, Uint8Array> {
  const tiles = new Map<number, Uint8Array>();
  let seed = 7;
  const rnd = (): number =>
    (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let z = 0; z <= MZ; z++) {
    for (let x = 0; x < 2 ** z; x++) {
      for (let y = 0; y < 2 ** z; y++) {
        const r = rnd();
        if (r < 0.1) continue;
        let t: Uint8Array;
        if (r < 0.55) t = new Uint8Array([1, 2, 3]);
        else if (r < 0.65) t = new Uint8Array([9, 9, 9, 9, z]);
        else {
          t = new Uint8Array(5 + Math.floor(rnd() * 40));
          for (let i = 0; i < t.length; i++) t[i] = Math.floor(rnd() * 256);
        }
        tiles.set(tileId(z, x, y), t);
      }
    }
  }
  return tiles;
}

const TINY: Limits = {
  partBytes: 4096,
  partsPerStep: 3,
  walkBytesPerStep: 2000,
  entriesPerChunk: 500,
  entriesPerLeafStep: 900,
  mergeGapBytes: 64,
  maxReadBytes: 3000,
};

const plainStep: StepRunner = async (_name, fn) => {
  const v = await fn();
  return (v === undefined ? v : JSON.parse(JSON.stringify(v))) as never;
};

async function extract(
  src: Uint8Array,
  rings: Parameters<typeof cover>[0],
  limits: Limits,
  step: StepRunner = plainStep,
  maxBytes?: number,
) {
  const store = new MemStore();
  const iv = cover(rings, MZ);
  const res = await runExtract(
    step,
    { up: new MemUpstream(src), store },
    {
      label: "t",
      tmp: "tmp/",
      outKey: "out.pmtiles",
      info: {
        minZoom: 0,
        maxZoom: MZ,
        bounds: bboxOf(rings),
        center: [0, 0, 2],
      },
      limits,
    },
    async () => iv,
    {
      create: async () => "u1",
      complete: async (id, parts) =>
        store.complete("out.pmtiles", id, parts, limits.partBytes),
    },
    maxBytes,
  );
  return { out: store.objects.get("out.pmtiles")!, iv, res, store };
}

const reader = (bytes: Uint8Array) => async (o: number, l: number) =>
  bytes.slice(o, o + l);

describe("PMTiles encoding", () => {
  it("numbers tiles as the pmtiles library does", () => {
    for (const [z, x, y] of [
      [0, 0, 0],
      [1, 1, 0],
      [5, 17, 9],
      [12, 3423, 1763],
      [14, 9605, 9016],
      [20, 600000, 500000],
    ] as const) {
      expect(tileId(z, x, y)).toBe(zxyToTileId(z, x, y));
    }
    expect(tileId(12, 3423, 1763)).toBe(19078479);
  });

  it("writes and reads back headers and directories, past 2^32", () => {
    const entries = [
      { tileId: 5, offset: 0, length: 10, runLength: 1 },
      { tileId: 9, offset: 10, length: 3, runLength: 4 },
      { tileId: 2 ** 40, offset: 2 ** 35, length: 7, runLength: 0 },
    ];
    expect(deserializeDirectory(serializeDirectory(entries))).toEqual(entries);
    const h = readHeader(
      writeHeader({
        rootDirectoryOffset: 127,
        rootDirectoryLength: 5,
        jsonMetadataOffset: 132,
        jsonMetadataLength: 9,
        leafDirectoryOffset: 2 ** 34,
        leafDirectoryLength: 100,
        tileDataOffset: 141,
        tileDataLength: 2 ** 34 - 141,
        numAddressedTiles: 5,
        numTileEntries: 4,
        numTileContents: 3,
        clustered: true,
        internalCompression: 2,
        tileCompression: 2,
        tileType: 1,
        minZoom: 0,
        maxZoom: 14,
        minLon: -26.5,
        minLat: -35.5,
        maxLon: 141.5,
        maxLat: 37.6,
        centerZoom: 5,
        centerLon: 31.0492,
        centerLat: -17.8292,
      }),
    );
    expect(h.leafDirectoryOffset).toBe(2 ** 34);
    expect(h.minLat).toBe(-35.5);
  });
});

describe("region cover", () => {
  it("a z6 cell is exactly its descendants plus its ancestors", () => {
    const iv = cover([bboxRing(cellBbox({ x: 37, y: 35 }))], 14);
    let expected = 6; // z0..z5 ancestors
    for (let z = 6; z <= 14; z++) expected += 4 ** (z - 6);
    expect(count(iv)).toBe(expected);
    expect(
      overlaps(
        iv,
        tileId(14, 37 * 256 + 5, 35 * 256 + 7),
        tileId(14, 37 * 256 + 5, 35 * 256 + 7) + 1,
      ),
    ).toBe(true);
    // The neighbour that only touches the cell's edge is not taken.
    const west = tileId(14, 37 * 256 - 1, 35 * 256 + 7);
    expect(overlaps(iv, west, west + 1)).toBe(false);
  });

  it("the documented regions: Harare and Singapore in, London out", () => {
    const rings = ringsOf(JSON.parse(regionsText));
    expect(bboxOf(rings)).toEqual([-26.5, -35.5, 141.5, 37.6]);
    const iv = cover(rings, 14);
    const has = (lon: number, lat: number) => {
      const t = tileOf(lon, lat, 14);
      const id = tileId(14, t.x, t.y);
      return overlaps(iv, id, id + 1);
    };
    expect(has(31.0492, -17.8292)).toBe(true);
    expect(has(103.8198, 1.3521)).toBe(true);
    expect(has(-0.1276, 51.5072)).toBe(false);
    expect(iv.length / 2).toBeLessThan(50_000);
  });

  it("adds the whole world down to a zoom, and nothing outside deeper", () => {
    const rings = ringsOf(JSON.parse(regionsText));
    const plain = cover(rings, 14);
    const iv = cover(rings, 14, WORLD_ZOOM);
    const world = (4 ** (WORLD_ZOOM + 1) - 1) / 3;
    expect(world).toBe(1365);
    expect(iv[0]).toBe(0);
    expect(iv[1]).toBeGreaterThanOrEqual(world);
    // Rio de Janeiro is outside both regions.
    for (const z of [0, 3, 5, 6, 14]) {
      const t = tileOf(-43.2, -22.9, z);
      const id = tileId(z, t.x, t.y);
      expect(overlaps(iv, id, id + 1)).toBe(z <= WORLD_ZOOM);
    }
    // Every zoom past it is as before.
    const deeper = (all: ReturnType<typeof cover>) => {
      const out: number[] = [];
      for (let i = 0; i < all.length; i += 2)
        if (all[i + 1]! > world)
          out.push(Math.max(world, all[i]!), all[i + 1]!);
      return out;
    };
    expect(deeper(iv)).toEqual(deeper(plain));
  });
});

// These build and read back whole archives tile by tile: slower than the
// 5-second default inside workerd.
describe("extract", { timeout: 120_000 }, () => {
  it("keeps exactly the covered tiles, byte for byte, in tiny and normal steps", async () => {
    const tiles = world();
    const src = await buildArchive(tiles, { leafSize: 16, maxZoom: MZ });
    const rings = [
      [
        [-50, -40],
        [120, -10],
        [0, 60],
        [-50, -40],
      ] as [number, number][],
    ];
    for (const limits of [
      TINY,
      {
        ...TINY,
        partBytes: 1 << 20,
        walkBytesPerStep: 1 << 20,
        entriesPerChunk: 1e6,
        maxReadBytes: 1 << 24,
      },
    ]) {
      const { out, iv } = await extract(src, rings, limits);
      const h = readHeader(out);
      expect(h.clustered).toBe(true);
      expect(h.rootDirectoryOffset + h.rootDirectoryLength).toBeLessThanOrEqual(
        16_384,
      );
      let kept = 0;
      for (const [id, want] of tiles) {
        const got = await readTile(reader(out), h, id);
        if (overlaps(iv, id, id + 1)) {
          expect(got).toEqual(want);
          kept++;
        } else {
          expect(got).toBeNull();
        }
      }
      expect(kept).toBe(h.numAddressedTiles);
      // Repeated tiles still share one copy.
      expect(h.numTileContents).toBeLessThan(h.numAddressedTiles / 2);
    }
  });

  it("survives every step being retried after its side effects", async () => {
    const tiles = world();
    const src = await buildArchive(tiles, { leafSize: 16, maxZoom: MZ });
    const rings = [bboxRing([10, -30, 60, 20])];
    const { out: once } = await extract(src, rings, TINY);
    // Each step runs, "fails" after writing, and runs again.
    const twice: StepRunner = async (name, fn) => {
      await fn();
      return plainStep(name, fn);
    };
    const { out: again } = await extract(src, rings, TINY, twice);
    expect(again).toEqual(once);
  });

  it("builds leaf directories the Worker serves tiles from", async () => {
    const tiles = new Map<number, Uint8Array>();
    // 6,000+ distinct entries: more than one root can hold, so leaves.
    for (let x = 0; x < 128; x++) {
      for (let y = 0; y < 64; y++)
        tiles.set(tileId(7, x, y), new Uint8Array([x, y, 7]));
    }
    tiles.set(0, new Uint8Array([0, 0, 0]));
    const src = await buildArchive(tiles, { leafSize: 64, maxZoom: MZ });
    const { out } = await extract(src, [bboxRing([-179, 0, 179, 85])], {
      ...TINY,
      partBytes: 8192,
      entriesPerChunk: 2000,
    });
    const h = readHeader(out);
    expect(h.leafDirectoryLength).toBeGreaterThan(0);
    // Served through the Worker and the pmtiles library, as production does.
    const bucket = new StubBucket().put("tiles/test.pmtiles", out);
    const res = await call("/v1/tiles/7/100/10.mvt", makeEnv(bucket));
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(
      new Uint8Array([100, 10, 7]),
    );
    const south = await call("/v1/tiles/7/100/100.mvt", makeEnv(bucket));
    expect(south.status).toBe(204);
  });

  it("stops a walk step at its entry limit, however many leaves one read brings", async () => {
    // Distinct tiles, so no two entries merge. A single read fetches every
    // leaf at once: only the entry limit can end a step.
    const tiles = new Map<number, Uint8Array>();
    for (let x = 0; x < 64; x++)
      for (let y = 0; y < 64; y++)
        tiles.set(tileId(6, x, y), new Uint8Array([x, y, 6]));
    const leafSize = 64;
    const src = await buildArchive(tiles, { leafSize, maxZoom: 6 });
    const up = new MemUpstream(src);
    const store = new MemStore();
    const world = cover([bboxRing([-179.9, -85, 179.9, 85])], 6);
    const p = await plan(up, store, "tmp/", world);
    expect(p.rootEntries).toBe(64);
    const limits: Limits = {
      ...TINY,
      walkBytesPerStep: 1 << 20,
      entriesPerChunk: 500,
    };
    let w = startWalk();
    for (let steps = 0; !w.done; steps++) {
      expect(steps).toBeLessThan(20);
      w = await walk(up, store, p, w, limits);
      expect(w.chunks.at(-1)!.entries).toBeLessThan(500 + leafSize);
    }
    expect(totalEntries(w)).toBe(tiles.size);
    expect(w.chunks.length).toBe(8);
  });

  it("carries more copied ranges between steps than one call can take", async () => {
    const src = await buildArchive(world(), { leafSize: 16, maxZoom: MZ });
    const up = new MemUpstream(src);
    const store = new MemStore();
    const p = await plan(up, store, "tmp/", cover([bboxRing([0, 0, 9, 9])], 2));
    const n = 200_000;
    const ranges = new Float64Array(2 + n * 3);
    ranges[0] = n;
    for (let i = 0; i < n; i++) ranges.set([i * 10, i * 5, 5], 2 + i * 3);
    await store.put("tmp/ranges-0.bin", new Uint8Array(ranges.buffer));
    const w = await walk(up, store, p, {
      ...startWalk(),
      rootIndex: p.rootEntries,
    });
    expect(w.done).toBe(true);
    const saved = (await store.get("tmp/ranges-1.bin"))!;
    expect(saved.length).toBe(ranges.byteLength);
  });

  it("refuses a region over its size limit, before anything is uploaded", async () => {
    const src = await buildArchive(world(), { leafSize: 16, maxZoom: MZ });
    await expect(
      extract(src, [bboxRing([-170, -80, 170, 80])], TINY, plainStep, 100),
    ).rejects.toBeInstanceOf(ExtractRefused);
  });
});

describe("refresh decisions", () => {
  const builds = [
    { key: "20261218.pmtiles", version: "4.15.2", size: 1 },
    { key: "20261220.pmtiles", version: "4.15.2", size: 1 },
    { key: "planet.pmtiles", version: "4.15.2" },
  ];

  it("picks the newest build of the expected schema, or skips", () => {
    expect(pickBuild(builds, {})).toMatchObject({
      action: "refresh",
      build: "20261220",
    });
    expect(pickBuild(builds, { currentBuild: "20261220" }).action).toBe("skip");
    expect(
      pickBuild(builds, { currentBuild: "20261220", force: true }).action,
    ).toBe("refresh");
    expect(pickBuild(builds, { skipThrough: "20261220" }).action).toBe("skip");
    expect(
      pickBuild([{ key: "20261227.pmtiles", version: "5.0.0" }], {}),
    ).toMatchObject({
      action: "fail",
    });
    expect(pickBuild(builds, { requested: "20261218" })).toMatchObject({
      build: "20261218",
    });
    expect(pickBuild(builds, { requested: "20260101" }).action).toBe("fail");
  });

  const header = {
    tileType: 1,
    tileCompression: 2,
    minZoom: 0,
    maxZoom: 14,
    clustered: true,
    minLon: -26.5,
    minLat: -35.5,
    maxLon: 141.5,
    maxLat: 37.6,
  } as Parameters<typeof checkArchive>[0]["header"];
  const good = {
    header,
    bytes: 7.8e9,
    previousBytes: 7.6e9,
    maxZoom: 14,
    bounds: [-26.5, -35.5, 141.5, 37.6] as const,
    samples: sampleTiles(14, [-26.5, -35.5, 141.5, 37.6]).map((t) => ({
      ...t,
      found: true,
      same: true,
    })),
    minBytes: 4e9,
  };

  it("passes a good archive and names every problem with a bad one", () => {
    expect(checkArchive(good)).toEqual([]);
    expect(good.samples.length).toBe(21);
    const bad = checkArchive({
      ...good,
      header: { ...header, tileCompression: 1, maxZoom: 13, maxLon: 60 },
      bytes: 3e9,
      samples: [
        { name: "Harare", z: 14, x: 9605, y: 9016, found: false, same: false },
      ],
    });
    expect(bad.join("\n")).toMatch(/compression/);
    expect(bad.join("\n")).toMatch(/maxzoom 13/);
    expect(bad.join("\n")).toMatch(/bounds/);
    expect(bad.join("\n")).toMatch(/under/);
    expect(bad.join("\n")).toMatch(/80 to 125/);
    expect(bad.join("\n")).toMatch(/Harare\) is missing/);
  });

  it("samples a tile of the world map outside the regions when asked", () => {
    const bounds = [-26.5, -35.5, 141.5, 37.6] as const;
    const extra = sampleTiles(14, bounds, WORLD_ZOOM).filter(
      (t) => !sampleTiles(14, bounds).some((s) => s.name === t.name),
    );
    expect(extra).toEqual([{ name: "Rio de Janeiro", z: 5, x: 12, y: 18 }]);
  });

  it("pointer: new version keeps the previous; rollback holds the build back", () => {
    const first = nextPointer({
      build: "20261220",
      run: "abc",
      key: "tiles/basemap/20261220-abc.pmtiles",
      bytes: 1,
      schema: "4.15.2",
      now: "2026-12-21T03:40:00Z",
      current: null,
      fallback: { key: "tiles/nyuchi-maps.pmtiles", version: "2" },
    });
    expect(first.version).toBe("b20261220-abc");
    expect(first.previous).toEqual({
      key: "tiles/nyuchi-maps.pmtiles",
      version: "2",
    });
    const back = rollbackPointer(first, "2026-12-28T04:05:00Z")!;
    expect(back.key).toBe("tiles/nyuchi-maps.pmtiles");
    expect(back.version).toBe("2-r202612280405");
    expect(back.skip_through).toBe("20261220");
    expect(back.previous).toBeUndefined();
    expect(rollbackPointer({ key: "a", version: "b" }, "x")).toBeNull();
  });

  it("cleanup removes only superseded refreshed archives past the grace period", () => {
    const day = 86_400_000;
    const now = Date.parse("2026-12-28T00:00:00Z");
    const keys = cleanupPlan(
      [
        { key: "tiles/nyuchi-maps.pmtiles", uploaded: now - 90 * day },
        { key: "tiles/basemap/a.pmtiles", uploaded: now - 30 * day },
        { key: "tiles/basemap/b.pmtiles", uploaded: now - 20 * day },
        { key: "tiles/basemap/c.pmtiles", uploaded: now - 20 * day },
        { key: "tiles/basemap/d.pmtiles", uploaded: now - 2 * day },
      ],
      {
        current: {
          key: "tiles/basemap/c.pmtiles",
          version: "x",
          previous: { key: "tiles/basemap/b.pmtiles", version: "y" },
        },
        nowMs: now,
        graceDays: 14,
      },
    );
    expect(keys).toEqual(["tiles/basemap/a.pmtiles"]);
  });

  it("smoke: the tile ETag names the archive", () => {
    expect(servesArchive('"abc123-80:14/9605/9028"', "abc123-80")).toBe(true);
    expect(servesArchive('"abc123-80:14/9605/9028"', '"abc123-80"')).toBe(true);
    expect(servesArchive('"old999:14/9605/9028"', "abc123-80")).toBe(false);
    expect(servesArchive('"abc:1/1/1"', "")).toBe(false);
  });
});

describe("region builds start on demand", () => {
  it("starts one Workflow run for a queued cell, and never throws", async () => {
    const created: unknown[] = [];
    const env = makeEnv(new StubBucket(), {
      TILES_WORKFLOW: {
        create: async (o: unknown) => {
          created.push(o);
          return {};
        },
      } as unknown as Workflow,
    });
    await startRegionBuild(env, "6/37/35");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ params: { mode: "regions" } });
    expect((created[0] as { id: string }).id).toMatch(
      /^region-6-37-35-\d{12}$/,
    );
    const failing = makeEnv(new StubBucket(), {
      TILES_WORKFLOW: {
        create: async () => {
          throw new Error("instance already exists");
        },
      } as unknown as Workflow,
    });
    await expect(startRegionBuild(failing, "6/37/35")).resolves.toBeUndefined();
    const switchedOff: unknown[] = [];
    const off = makeEnv(new StubBucket(), {
      REGION_BUILD_ON_DEMAND: "off",
      TILES_WORKFLOW: {
        create: async (o: unknown) => void switchedOff.push(o),
      } as unknown as Workflow,
    });
    await startRegionBuild(off, "6/37/35");
    expect(switchedOff).toHaveLength(0);
  });
});

describe("warming after a switch", { timeout: 30_000 }, () => {
  it("answers from the previous archive's cached tile, then fills the new one", async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const make = async (t: string) =>
      buildArchive(
        new Map([
          [tileId(2, 1, 1), enc(t)],
          [0, enc(t)],
        ]),
        { maxZoom: 3 },
      );
    const path = "/v1/tiles/2/1/1.mvt";
    const oldB = new StubBucket().put(
      "tiles/test.pmtiles",
      await make("old-tile"),
      "old1",
    );
    const env1 = makeEnv(oldB, {
      EDGE_CACHE: "on",
      TILES_VERSION: "warm-old",
      TILES_POINTER_KEY: "tiles/warm-none.json",
    });
    const one = makeCtx();
    expect(await (await call(path, env1, undefined, one.ctx)).text()).toBe(
      "old-tile",
    );
    await one.settle();

    const pointer = (updated: string) =>
      JSON.stringify({
        key: "tiles/basemap/new.pmtiles",
        version: "warm-new",
        updated,
        previous: { key: "tiles/test.pmtiles", version: "warm-old" },
      });
    const newB = new StubBucket()
      .put("tiles/test.pmtiles", await make("old-tile"), "old1")
      .put("tiles/basemap/new.pmtiles", await make("new-tile"), "new1")
      .put("tiles/warm-current.json", pointer(new Date().toISOString()));
    const env2 = makeEnv(newB, {
      EDGE_CACHE: "on",
      TILES_VERSION: "warm-old",
      TILES_POINTER_KEY: "tiles/warm-current.json",
    });
    const two = makeCtx();
    const first = await call(path, env2, undefined, two.ctx);
    expect(first.headers.get("X-Tile-Cache")).toBe("previous");
    expect(await first.text()).toBe("old-tile");
    await two.settle();
    // The new tile is read and cached in the background.
    let second = await call(path, env2, undefined, makeCtx().ctx);
    for (let i = 0; i < 50 && second.headers.get("X-Tile-Cache"); i++) {
      await second.body?.cancel();
      await new Promise((r) => setTimeout(r, 20));
      second = await call(path, env2, undefined, makeCtx().ctx);
    }
    expect(second.headers.get("X-Tile-Cache")).toBeNull();
    expect(await second.text()).toBe("new-tile");

    // Long after the switch, the previous archive's tiles are not used.
    const stale = new StubBucket()
      .put("tiles/basemap/new.pmtiles", await make("new-tile"), "new1")
      .put(
        "tiles/warm-stale.json",
        pointer("2026-01-01T00:00:00Z").replace(/warm-new/, "warm-new-2"),
      );
    const res = await call(
      path,
      makeEnv(stale, {
        EDGE_CACHE: "on",
        TILES_POINTER_KEY: "tiles/warm-stale.json",
      }),
      undefined,
      makeCtx().ctx,
    );
    expect(await res.text()).toBe("new-tile");
  });
});
