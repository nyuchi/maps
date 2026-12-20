#!/usr/bin/env node
// The weekly base-map refresh: the decisions of
// .github/workflows/tiles-refresh.yml, kept here so they are tested
// (scripts/tiles/refresh.test.mjs, run with
// `node --test scripts/tiles/refresh.test.mjs`).
//
// The workflow does the heavy lifting (pmtiles extract, the R2 upload with
// the AWS CLI); this script decides and checks:
//
//   pick      which Protomaps daily build to use, or none
//   check     an archive (local file or the uploaded R2 object) is fit to serve
//   pointer   the new tiles/current.json, keeping the old one as `previous`
//   cleanup   which superseded archives can be deleted
//   smoke     the live service serves the new archive
//
// Node built-ins only, so it needs no `npm ci`. Every subcommand prints JSON
// on stdout and exits non-zero with a ::error:: line when a check fails.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Where every refreshed archive lives. tiles/nyuchi-maps.pmtiles (the
 * original, named by TILES_KEY) is outside it and never deleted here. */
export const ARCHIVE_PREFIX = "tiles/basemap/";
export const BUILDS_URL = "https://build-metadata.protomaps.dev/builds.json";
export const BUILD_URL = (build) =>
  `https://build.protomaps.com/${build}.pmtiles`;

// ---- pick ------------------------------------------------------------------

const BUILD_RE = /^(\d{8})\.pmtiles$/;

/**
 * The newest build whose basemap schema major version is the one the styles
 * were made for. Protomaps keeps every build of the past week, so the newest
 * listed one is always downloadable. A build no newer than the live one is
 * not picked (nothing to do), unless `force`.
 */
export function pickBuild(
  builds,
  { schemaMajor, currentBuild, skipThrough, requested, force = false },
) {
  const usable = [];
  for (const b of Array.isArray(builds) ? builds : []) {
    const m = BUILD_RE.exec(b?.key ?? "");
    if (!m || typeof b.version !== "string") continue;
    usable.push({
      build: m[1],
      version: b.version,
      major: Number(b.version.split(".")[0]),
      size: Number(b.size) || 0,
    });
  }
  usable.sort((a, b) => b.build.localeCompare(a.build));
  if (requested) {
    const hit = usable.find((b) => b.build === requested);
    if (!hit)
      return { action: "fail", reason: `build ${requested} is not listed` };
    if (hit.major !== schemaMajor) {
      return {
        action: "fail",
        reason: `build ${requested} has schema ${hit.version}; the styles expect ${schemaMajor}.x`,
      };
    }
    return { action: "refresh", ...hit };
  }
  const newest = usable[0];
  if (!newest) return { action: "fail", reason: "no builds listed" };
  if (newest.major !== schemaMajor) {
    // A new major schema needs a style check before it is served.
    return {
      action: "fail",
      reason: `newest build ${newest.build} has schema ${newest.version}; the styles expect ${schemaMajor}.x. Check @protomaps/basemaps before refreshing.`,
    };
  }
  if (!force && currentBuild && newest.build <= currentBuild) {
    return {
      action: "skip",
      reason: `live archive is already build ${currentBuild}`,
      ...newest,
    };
  }
  // After a rollback, wait for a build newer than the one rolled back.
  if (!force && skipThrough && newest.build <= skipThrough) {
    return {
      action: "skip",
      reason: `build ${skipThrough} was rolled back; waiting for a newer one`,
      ...newest,
    };
  }
  return { action: "refresh", ...newest };
}

// ---- check -----------------------------------------------------------------

/** [minLon, minLat, maxLon, maxLat] of every feature of a GeoJSON file. */
export function featureBboxes(geojson) {
  const out = [];
  for (const f of geojson.features ?? []) {
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    const walk = (c) => {
      if (typeof c[0] === "number") {
        b = [
          Math.min(b[0], c[0]),
          Math.min(b[1], c[1]),
          Math.max(b[2], c[0]),
          Math.max(b[3], c[1]),
        ];
      } else c.forEach(walk);
    };
    walk(f.geometry.coordinates);
    out.push({ name: f.properties?.name ?? "?", bbox: b });
  }
  return out;
}

/** Slippy-map tile of a point. */
export function tileOf(lon, lat, z) {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const r = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n,
  );
  return { z, x, y };
}

/** City centres every refreshed archive must hold, at street level. */
export const SAMPLE_PLACES = [
  ["Harare", 31.0492, -17.8292],
  ["Mutare", 32.6709, -18.9707],
  ["Bulawayo", 28.5833, -20.15],
  ["Nairobi", 36.8219, -1.2921],
  ["Lagos", 3.3792, 6.5244],
  ["Cairo", 31.2357, 30.0444],
  ["Antananarivo", 47.5079, -18.8792],
  ["Singapore", 103.8198, 1.3521],
  ["Jakarta", 106.8456, -6.2088],
  ["Manila", 120.9842, 14.5995],
];

export function sampleTiles(maxzoom) {
  const out = [{ name: "world", z: 0, x: 0, y: 0 }];
  for (const [name, lon, lat] of SAMPLE_PLACES) {
    for (const z of [8, maxzoom]) out.push({ name, ...tileOf(lon, lat, z) });
  }
  return out;
}

/**
 * Problems with an archive header (`pmtiles show --header-json`), its size
 * and its sample tiles. An empty list means fit to serve.
 */
export function checkArchive({
  header,
  bytes,
  previousBytes,
  regions,
  maxzoom,
  tiles,
  minBytes = 4e9,
}) {
  const problems = [];
  if (header?.tile_type !== "mvt") {
    problems.push(`tile type is ${header?.tile_type}, expected mvt`);
  }
  // The Worker passes tile bytes through compressed and refuses anything but
  // gzip (or none) with a 500.
  if (header?.tile_compression !== "gzip") {
    problems.push(
      `tile compression is ${header?.tile_compression}, expected gzip`,
    );
  }
  if (header?.minzoom !== 0)
    problems.push(`minzoom is ${header?.minzoom}, expected 0`);
  if (header?.maxzoom !== maxzoom) {
    problems.push(`maxzoom is ${header?.maxzoom}, expected ${maxzoom}`);
  }
  const hb = header?.bounds;
  if (!Array.isArray(hb) || hb.length !== 4) {
    problems.push("header has no bounds");
  } else {
    // The extract's bounds must cover every region (half a degree of slack).
    for (const { name, bbox } of regions) {
      const covers =
        hb[0] <= bbox[0] + 0.5 &&
        hb[1] <= bbox[1] + 0.5 &&
        hb[2] >= bbox[2] - 0.5 &&
        hb[3] >= bbox[3] - 0.5;
      if (!covers) problems.push(`bounds ${hb.join(",")} do not cover ${name}`);
    }
  }
  if (!(bytes >= minBytes)) {
    problems.push(`archive is ${bytes} bytes, below the ${minBytes} floor`);
  }
  if (previousBytes > 0 && bytes > 0) {
    const ratio = bytes / previousBytes;
    if (ratio < 0.8 || ratio > 1.25) {
      problems.push(
        `archive is ${bytes} bytes, ${Math.round(ratio * 100)}% of the live one (${previousBytes}); expected 80% to 125%`,
      );
    }
  }
  for (const t of tiles ?? []) {
    if (!(t.bytes > 0))
      problems.push(`no tile ${t.z}/${t.x}/${t.y} (${t.name})`);
  }
  return problems;
}

// ---- pointer ---------------------------------------------------------------

/**
 * The next tiles/current.json. `version` is the edge cache key segment, so a
 * new one retires every cached tile of the old archive. With no pointer yet,
 * the archive TILES_KEY names becomes `previous`.
 */
export function nextPointer({
  build,
  run,
  key,
  bytes,
  schema,
  now,
  current,
  fallback,
}) {
  const previous = current?.key
    ? { key: current.key, version: current.version }
    : fallback;
  return {
    key,
    // Unique per run, so even a forced re-run of the same build retires the
    // tiles cached from the archive it replaces.
    version: run ? `b${build}-${run}` : `b${build}`,
    build,
    schema,
    bytes,
    updated: now,
    source: BUILD_URL(build),
    previous,
  };
}

/** The pointer that undoes the live one, or null when there is no previous. */
export function rollbackPointer(current, now) {
  if (!current?.previous?.key) return null;
  return {
    key: current.previous.key,
    // A fresh version, so tiles cached since the switch are retired too.
    version: `${current.previous.version}-r${now.replace(/\D/g, "").slice(0, 12)}`,
    updated: now,
    rolled_back_from: { key: current.key, version: current.version },
    // The weekly run skips builds up to this one, so it does not put the
    // rolled-back build straight back.
    skip_through: current.build,
  };
}

// ---- cleanup ---------------------------------------------------------------

/**
 * Refreshed archives that can go: under ARCHIVE_PREFIX, not the live or the
 * previous one, and last modified more than `graceDays` ago. Anything outside
 * the prefix, including the original tiles/nyuchi-maps.pmtiles, is kept.
 */
export function cleanupPlan(objects, { current, nowMs, graceDays }) {
  const keep = new Set([current?.key, current?.previous?.key].filter(Boolean));
  const cutoff = nowMs - graceDays * 86_400_000;
  return (objects ?? [])
    .filter(
      (o) =>
        typeof o?.Key === "string" &&
        o.Key.startsWith(ARCHIVE_PREFIX) &&
        o.Key.endsWith(".pmtiles") &&
        !keep.has(o.Key) &&
        Date.parse(o.LastModified) < cutoff,
    )
    .map((o) => o.Key);
}

// ---- fallback --------------------------------------------------------------

/**
 * TILES_KEY and TILES_VERSION from wrangler.jsonc: what the Worker serves
 * when there is no pointer, and the first pointer's `previous`.
 */
export function fallbackFromWrangler(text) {
  const v = (name) =>
    (new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`).exec(text) ?? [])[1] ?? "";
  return { key: v("TILES_KEY"), version: v("TILES_VERSION") };
}

// ---- smoke -----------------------------------------------------------------

/** The tile ETag the Worker sends for an archive: "<archive etag>:z/x/y". */
export function servesArchive(tileEtag, archiveEtag) {
  const want = String(archiveEtag ?? "")
    .replace(/^W\//, "")
    .replace(/"/g, "");
  return (
    !!want &&
    String(tileEtag ?? "")
      .replace(/"/g, "")
      .startsWith(`${want}:`)
  );
}

// ---- CLI -------------------------------------------------------------------

function fail(message) {
  console.log(`::error::${message}`);
  process.exit(1);
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[a.slice(2)] = true;
    else out[a.slice(2)] = argv[++i];
  }
  return out;
}

function readJson(path, fallback = null) {
  if (!path) return fallback;
  try {
    const text = readFileSync(path, "utf8").trim();
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

/** Run pmtiles with an argument array (never a shell). */
function pmtiles(argv, opts = {}) {
  return spawnSync("pmtiles", argv, {
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = args(rest);

  if (cmd === "pick") {
    const res = await fetch(BUILDS_URL, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) fail(`builds list answered HTTP ${res.status}`);
    const current = readJson(a.current);
    const picked = pickBuild(await res.json(), {
      schemaMajor: Number(a["schema-major"]),
      currentBuild: current?.build,
      skipThrough: current?.skip_through,
      requested: typeof a.build === "string" && a.build ? a.build : undefined,
      force: a.force === "true" || a.force === true,
    });
    console.log(JSON.stringify(picked));
    if (picked.action === "fail") fail(picked.reason);
    return;
  }

  if (cmd === "check") {
    // --archive is a local file, or with --bucket the object key in R2.
    const maxzoom = Number(a.maxzoom);
    const bucket = typeof a.bucket === "string" ? [`--bucket=${a.bucket}`] : [];
    const show = pmtiles(["show", a.archive, ...bucket, "--header-json"]);
    if (show.status !== 0) fail(`pmtiles show failed: ${show.stderr}`);
    const header = JSON.parse(show.stdout.toString());
    const regions = featureBboxes(
      readJson(a.regions ?? join(HERE, "..", "extract-regions.geojson")),
    );
    const tiles = sampleTiles(maxzoom).map((t) => {
      const r = pmtiles([
        "tile",
        a.archive,
        String(t.z),
        String(t.x),
        String(t.y),
        ...bucket,
      ]);
      return { ...t, bytes: r.status === 0 ? r.stdout.length : 0 };
    });
    const problems = checkArchive({
      header,
      bytes: Number(a.bytes),
      previousBytes:
        Number(a["previous-bytes"]) || Number(readJson(a.current)?.bytes) || 0,
      regions,
      maxzoom,
      tiles,
    });
    console.log(JSON.stringify({ header, tiles, problems }));
    if (problems.length) fail(`archive check failed: ${problems.join("; ")}`);
    return;
  }

  if (cmd === "pointer") {
    const current = readJson(a.current);
    console.log(
      JSON.stringify(
        nextPointer({
          build: a.build,
          run: typeof a.run === "string" ? a.run : undefined,
          key: a.key,
          bytes: Number(a.bytes),
          schema: a.schema,
          now: new Date().toISOString(),
          current,
          fallback: { key: a["fallback-key"], version: a["fallback-version"] },
        }),
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "fallback") {
    const { key, version } = fallbackFromWrangler(
      readFileSync(a.wrangler ?? "wrangler.jsonc", "utf8"),
    );
    if (!key) fail("TILES_KEY not found in wrangler.jsonc");
    console.log(`FALLBACK_KEY=${key}`);
    console.log(`FALLBACK_VERSION=${version}`);
    return;
  }

  if (cmd === "rollback") {
    const p = rollbackPointer(readJson(a.current), new Date().toISOString());
    if (!p) fail("the live pointer names no previous archive to roll back to");
    console.log(JSON.stringify(p, null, 2));
    return;
  }

  if (cmd === "cleanup") {
    const listed = readJson(a.list, {});
    const keys = cleanupPlan(listed.Contents ?? [], {
      current: readJson(a.current),
      nowMs: Date.now(),
      graceDays: Number(a["grace-days"]),
    });
    console.log(JSON.stringify(keys));
    return;
  }

  if (cmd === "smoke") {
    const base = String(a.url).replace(/\/$/, "");
    const tj = await fetch(`${base}/v1/tiles.json`, { cache: "no-store" });
    if (tj.status !== 200) fail(`GET /v1/tiles.json answered ${tj.status}`);
    const body = await tj.json();
    if (body.maxzoom !== Number(a.maxzoom)) {
      fail(`TileJSON maxzoom is ${body.maxzoom}, expected ${a.maxzoom}`);
    }
    const results = [];
    for (const t of sampleTiles(Number(a.maxzoom))
      .filter((t) => t.z > 0)
      .slice(0, 4)) {
      const r = await fetch(`${base}/v1/tiles/${t.z}/${t.x}/${t.y}.mvt`);
      const len = (await r.arrayBuffer()).byteLength;
      const etag = r.headers.get("ETag");
      results.push({ ...t, status: r.status, len, etag });
      if (r.status !== 200 || len === 0)
        fail(`tile ${t.z}/${t.x}/${t.y} answered ${r.status} (${len} bytes)`);
      // The hard check: no tile still comes from the archive just replaced.
      if (a["old-etag"] && servesArchive(etag, a["old-etag"])) {
        fail(
          `tile ${t.z}/${t.x}/${t.y} still comes from the old archive (ETag ${etag})`,
        );
      }
      if (a.etag && !servesArchive(etag, a.etag)) {
        console.log(
          `::warning::tile ${t.z}/${t.x}/${t.y} ETag ${etag} does not name the uploaded object's ETag ${a.etag}`,
        );
      }
    }
    console.log(JSON.stringify({ ok: true, results }));
    return;
  }

  fail(
    `unknown command ${cmd}; use pick, check, pointer, rollback, cleanup, fallback or smoke`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => fail(String(err?.stack ?? err)));
}
