// Tests for the weekly refresh's decisions: node --test scripts/tiles/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  checkArchive,
  cleanupPlan,
  fallbackFromWrangler,
  featureBboxes,
  nextPointer,
  pickBuild,
  rollbackPointer,
  sampleTiles,
  servesArchive,
  tileOf,
} from "./refresh.mjs";

const builds = [
  { key: "20261218.pmtiles", version: "4.15.2", size: 140461951965 },
  { key: "20261220.pmtiles", version: "4.15.2", size: 140476832858 },
  { key: "20261219.pmtiles", version: "4.15.2", size: 140468972654 },
  { key: "notes.txt", version: "4.0.0" },
];

test("pick: the newest build of the expected schema", () => {
  const p = pickBuild(builds, { schemaMajor: 4 });
  assert.equal(p.action, "refresh");
  assert.equal(p.build, "20261220");
});

test("pick: skips when the live archive is already that build", () => {
  const p = pickBuild(builds, { schemaMajor: 4, currentBuild: "20261220" });
  assert.equal(p.action, "skip");
  assert.equal(
    pickBuild(builds, { schemaMajor: 4, currentBuild: "20261220", force: true })
      .action,
    "refresh",
  );
});

test("pick: waits for a build newer than one that was rolled back", () => {
  assert.equal(
    pickBuild(builds, { schemaMajor: 4, skipThrough: "20261220" }).action,
    "skip",
  );
  assert.equal(
    pickBuild(builds, { schemaMajor: 4, skipThrough: "20261219" }).action,
    "refresh",
  );
});

test("pick: refuses a new schema major instead of serving it", () => {
  const p = pickBuild(
    [...builds, { key: "20261221.pmtiles", version: "5.0.0" }],
    {
      schemaMajor: 4,
    },
  );
  assert.equal(p.action, "fail");
  assert.match(p.reason, /schema 5\.0\.0/);
});

test("pick: a requested build must be listed and of the right schema", () => {
  assert.equal(
    pickBuild(builds, { schemaMajor: 4, requested: "20261219" }).build,
    "20261219",
  );
  assert.equal(
    pickBuild(builds, { schemaMajor: 4, requested: "20200101" }).action,
    "fail",
  );
});

const regions = featureBboxes(
  JSON.parse(
    readFileSync(
      new URL("../extract-regions.geojson", import.meta.url),
      "utf8",
    ),
  ),
);

const goodHeader = {
  tile_type: "mvt",
  tile_compression: "gzip",
  minzoom: 0,
  maxzoom: 14,
  bounds: [-26.5, -35.5, 141.5, 37.6],
  center: [0, 0, 0],
};
const goodTiles = sampleTiles(14).map((t) => ({ ...t, bytes: 1000 }));

test("regions: the two documented bounding boxes", () => {
  assert.deepEqual(
    regions.map((r) => r.name),
    ["Africa", "South East Asia"],
  );
  // The bounding boxes scripts/build-extract.md documents.
  assert.deepEqual(regions[0].bbox, [-26.5, -35.5, 64.5, 37.6]);
  assert.deepEqual(regions[1].bbox, [92, -11.5, 141.5, 28.6]);
});

test("check: a good archive passes", () => {
  assert.deepEqual(
    checkArchive({
      header: goodHeader,
      bytes: 7.8e9,
      previousBytes: 7.7e9,
      regions,
      maxzoom: 14,
      tiles: goodTiles,
    }),
    [],
  );
});

test("check: catches wrong compression, zoom, bounds, size and missing tiles", () => {
  const problems = checkArchive({
    header: {
      ...goodHeader,
      tile_compression: "zstd",
      maxzoom: 12,
      bounds: [0, 0, 10, 10],
    },
    bytes: 3e9,
    previousBytes: 7.8e9,
    regions,
    maxzoom: 14,
    tiles: [{ name: "Harare", z: 14, x: 1, y: 2, bytes: 0 }],
  });
  const text = problems.join("\n");
  for (const want of [
    "compression",
    "maxzoom",
    "Africa",
    "South East Asia",
    "floor",
    "% of the live",
    "Harare",
  ]) {
    assert.match(text, new RegExp(want));
  }
});

test("tileOf: Harare at z14", () => {
  assert.deepEqual(tileOf(31.0492, -17.8292, 14), { z: 14, x: 9605, y: 9016 });
});

test("pointer: new version, previous kept; first run falls back to the vars", () => {
  const now = "2026-12-21T03:40:00.000Z";
  const first = nextPointer({
    build: "20261220",
    key: "tiles/basemap/20261220.pmtiles",
    bytes: 1,
    schema: "4.15.2",
    now,
    current: null,
    fallback: { key: "tiles/nyuchi-maps.pmtiles", version: "2" },
  });
  assert.equal(first.version, "b20261220");
  assert.equal(
    nextPointer({
      build: "20261220",
      run: "9876543210",
      key: "k",
      now,
      current: null,
    }).version,
    "b20261220-9876543210",
  );
  assert.deepEqual(first.previous, {
    key: "tiles/nyuchi-maps.pmtiles",
    version: "2",
  });
  const second = nextPointer({
    build: "20261227",
    key: "tiles/basemap/20261227.pmtiles",
    bytes: 1,
    schema: "4.15.2",
    now,
    current: first,
    fallback: { key: "x", version: "y" },
  });
  assert.deepEqual(second.previous, { key: first.key, version: first.version });
});

test("rollback: back to previous under a fresh version, holding the build", () => {
  const live = {
    key: "tiles/basemap/20261227.pmtiles",
    version: "b20261227",
    build: "20261227",
    previous: { key: "tiles/basemap/20261220.pmtiles", version: "b20261220" },
  };
  const r = rollbackPointer(live, "2026-12-28T04:05:06.000Z");
  assert.equal(r.key, "tiles/basemap/20261220.pmtiles");
  assert.equal(r.version, "b20261220-r202612280405");
  assert.match(r.version, /^[A-Za-z0-9._-]{1,64}$/);
  assert.equal(r.skip_through, "20261227");
  assert.equal(rollbackPointer({ key: "a", version: "b" }, "x"), null);
});

test("cleanup: only superseded refreshed archives past the grace period", () => {
  const now = Date.parse("2026-12-28T00:00:00Z");
  const old = "2026-12-01T00:00:00Z";
  const keys = cleanupPlan(
    [
      { Key: "tiles/nyuchi-maps.pmtiles", LastModified: old },
      { Key: "tiles/current.json", LastModified: old },
      { Key: "tiles/regions/6-36-35-abc.pmtiles", LastModified: old },
      { Key: "tiles/basemap/20261206.pmtiles", LastModified: old },
      { Key: "tiles/basemap/20261213.pmtiles", LastModified: old },
      { Key: "tiles/basemap/20261220.pmtiles", LastModified: old },
      {
        Key: "tiles/basemap/20261227.pmtiles",
        LastModified: "2026-12-27T00:00:00Z",
      },
    ],
    {
      current: {
        key: "tiles/basemap/20261227.pmtiles",
        previous: { key: "tiles/basemap/20261220.pmtiles" },
      },
      nowMs: now,
      graceDays: 14,
    },
  );
  assert.deepEqual(keys, [
    "tiles/basemap/20261206.pmtiles",
    "tiles/basemap/20261213.pmtiles",
  ]);
});

test("smoke: the tile ETag names the archive", () => {
  assert.ok(servesArchive('"abc123-80:14/9605/9028"', '"abc123-80"'));
  assert.ok(!servesArchive('"old999:14/9605/9028"', '"abc123-80"'));
  assert.ok(!servesArchive('"abc:1/1/1"', ""));
});

test("fallback: TILES_KEY and TILES_VERSION from the real wrangler.jsonc", () => {
  const text = readFileSync(
    new URL("../../wrangler.jsonc", import.meta.url),
    "utf8",
  );
  assert.deepEqual(fallbackFromWrangler(text), {
    key: "tiles/nyuchi-maps.pmtiles",
    version: "2",
  });
});
