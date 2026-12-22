import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetBreakers } from "../src/breaker";
import { preloadTiles } from "../src/storage/preload";
import { HOME } from "../src/storage/places";
import {
  EMPTY_TILE,
  OBJECT_ETAG,
  STORAGE_ORIGIN,
  objectPath,
  packStart,
  rangePath,
  startPath,
  tilePath,
  unpackStart,
} from "../src/storage/protocol";
import { loadAll } from "../src/storage/load";
import region, { run as runRegion } from "../src/storage/region";
import storage, {
  archiveTag,
  handle,
  preloadPaths,
} from "../src/storage/worker";
import type { Env } from "../src/types";
import { StubBucket, buildPmtiles, call, makeCtx, makeEnv } from "./helpers";

const KEY = "tiles/test.pmtiles";
const enc = (text: string) => new TextEncoder().encode(text);
const archive = (text: string, metadata?: Record<string, unknown>) =>
  buildPmtiles(
    [
      { z: 0, x: 0, y: 0, data: enc(`${text}-a`) },
      { z: 2, x: 1, y: 1, data: enc(`${text}-b`) },
    ],
    { metadata: metadata ?? { vector_layers: [{ id: "water", fields: {} }] } },
  );
const bucketWith = (text: string, etag: string) =>
  new StubBucket().put(KEY, archive(text), etag);

const ask = (path: string, env: Env) =>
  handle(new Request(`${STORAGE_ORIGIN}${path}`), env);

/** A STORAGE binding that runs the storage Worker over its own bucket. */
function near(bucket: StubBucket) {
  const env = makeEnv(bucket);
  const paths: string[] = [];
  const binding = {
    fetch: async (input: string) => {
      const url = new URL(input);
      paths.push(url.pathname + url.search);
      return handle(new Request(url), env);
    },
  } as unknown as Fetcher;
  return { binding, paths };
}

/** A binding that answers every call the same way. */
const always = (answer: () => Promise<Response>) => {
  const fetch = vi.fn(answer);
  return { binding: { fetch } as unknown as Fetcher, fetch };
};

beforeEach(() => resetBreakers());

describe("the storage Worker", () => {
  it("answers a tile as opaque bytes, kept for a month under its archive", async () => {
    const env = makeEnv(bucketWith("one", "e1"));
    const res = await ask(
      tilePath({ key: KEY, etag: "e1", z: 2, x: 1, y: 1 }),
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("one-b");
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=2592000, no-transform",
    );
    expect(res.headers.get("Cache-Tag")).toBe(archiveTag("e1"));
    expect(res.headers.get(OBJECT_ETAG)).toBe("e1");
  });

  it("says so when the archive holds no such tile", async () => {
    const env = makeEnv(bucketWith("one", "e1"));
    const res = await ask(
      tilePath({ key: KEY, etag: "e1", z: 2, x: 3, y: 3 }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get(EMPTY_TILE)).toBe("1");
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it("never keeps a tile under the name of another archive", async () => {
    const env = makeEnv(bucketWith("new", "e2"));
    const res = await ask(
      tilePath({ key: KEY, etag: "e1", z: 2, x: 1, y: 1 }),
      env,
    );
    expect(res.status).toBe(409);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("picks up a replaced archive in an isolate that knew the old one", async () => {
    const bucket = bucketWith("old", "e1");
    const env = makeEnv(bucket);
    const at = (etag: string) =>
      ask(tilePath({ key: KEY, etag, z: 2, x: 1, y: 1 }), env);
    expect(await (await at("e1")).text()).toBe("old-b");
    bucket.put(KEY, archive("a-new-archive"), "e2");
    const res = await at("e2");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("a-new-archive-b");
  });

  it("rechecks the header soon, and keeps ranges that name an ETag", async () => {
    const env = makeEnv(bucketWith("one", "e1"));
    const header = await ask(
      rangePath({ key: KEY, offset: 0, length: 127 }),
      env,
    );
    expect(header.headers.get(OBJECT_ETAG)).toBe("e1");
    expect(header.headers.get("Cache-Control")).toContain("max-age=300,");
    const pinned = await ask(
      rangePath({ key: KEY, offset: 0, length: 127, etag: "e1" }),
      env,
    );
    expect(pinned.headers.get("Cache-Control")).toContain("max-age=2592000");
    const stale = await ask(
      rangePath({ key: KEY, offset: 0, length: 127, etag: "e0" }),
      env,
    );
    expect(stale.status).toBe(409);
  });

  it("serves glyphs, sprites and the manifest, and nothing else", async () => {
    const bucket = bucketWith("one", "e1")
      .put("fonts/Noto Sans Regular/0-255.pbf", "glyphs", "f1")
      .put("tiles/regions.json", "{}", "m1")
      .put("private/notes.txt", "no", "p1");
    const env = makeEnv(bucket);
    const font = await ask(
      objectPath("fonts/Noto Sans Regular/0-255.pbf"),
      env,
    );
    expect(await font.text()).toBe("glyphs");
    const manifest = await ask(objectPath("tiles/regions.json"), env);
    expect(manifest.headers.get("Cache-Control")).toContain("max-age=20,");
    expect((await ask(objectPath("sprites/gone.json"), env)).status).toBe(404);
    expect((await ask(objectPath("private/notes.txt"), env)).status).toBe(400);
    expect((await ask(objectPath("tiles/../private"), env)).status).toBe(400);
  });

  it("answers 503, not kept, when the bucket fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bucket = bucketWith("one", "e1");
    bucket.failNext = new Error("R2 down");
    const res = await ask(
      rangePath({ key: KEY, offset: 0, length: 127 }),
      makeEnv(bucket),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("answers no other method or path", async () => {
    const env = makeEnv(bucketWith("one", "e1"));
    const send = (path: string, method: string) =>
      storage.fetch(
        new Request(`${STORAGE_ORIGIN}${path}`, { method }) as Request<
          unknown,
          IncomingRequestCfProperties
        >,
        env,
        makeCtx().ctx,
      );
    expect((await send("/", "GET")).status).toBe(404);
    expect((await send("/object?key=x", "POST")).status).toBe(404);
  });
});

/** The storage Worker with a cache in front that forgets nothing, as in production. */
function cached(bucket: StubBucket) {
  const env = makeEnv(bucket);
  const kept = new Map<string, Response>();
  return {
    fetch: async (input: string) => {
      const hit = kept.get(input);
      if (hit) return hit.clone();
      const res = await handle(new Request(input), env);
      if (res.headers.get("Cache-Control") !== "no-store") {
        kept.set(input, res.clone());
      }
      return res;
    },
  } as unknown as Fetcher;
}

describe("replacing the archive under the same key", () => {
  it("never serves the old archive's tiles under the new version", async () => {
    const bucket = bucketWith("old", "e1");
    const STORAGE = cached(bucket);
    const at = (version: string) =>
      call(
        "/v1/tiles/2/1/1.mvt",
        // A new isolate each time, as after a deploy.
        makeEnv(new StubBucket().put(KEY, archive("unused"), "e2"), {
          STORAGE,
          TILES_VERSION: version,
        }),
      );
    expect(await (await at("1")).text()).toBe("old-b");
    bucket.put(KEY, archive("a-new-archive"), "e2");
    expect(await (await at("2")).text()).toBe("a-new-archive-b");
  });

  it("reads a doubted header from the bucket, never from the shared copy", async () => {
    const bucket = bucketWith("old", "e1");
    const STORAGE = cached(bucket);
    // The shared cache still describes e1 and holds none of its tiles.
    await STORAGE.fetch(
      `${STORAGE_ORIGIN}${rangePath({ key: KEY, offset: 0, length: 16384 })}`,
    );
    const data = archive("a-new-archive");
    bucket.put(KEY, data, "e2");
    const isolate = () =>
      makeEnv(new StubBucket().put(KEY, data, "e2"), { STORAGE });
    const tile = await call("/v1/tiles/2/1/1.mvt", isolate());
    expect(tile.status).toBe(200);
    expect(await tile.text()).toBe("a-new-archive-b");
    expect((await call("/v1/tiles.json", isolate())).status).toBe(200);
  });
});

describe("the public Worker with the storage Worker behind it", () => {
  it("reads nothing from the bucket itself", async () => {
    const own = new StubBucket();
    const { binding, paths } = near(bucketWith("one", "e1"));
    const env = makeEnv(own, { STORAGE: binding });
    const res = await call("/v1/tiles/2/1/1.mvt", env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("one-b");
    expect(res.headers.get("ETag")).toBe('"e1:2/1/1"');
    expect(own.gets).toHaveLength(0);
    expect(paths).toContain(
      tilePath({ key: KEY, etag: "e1", z: 2, x: 1, y: 1 }),
    );
    const tj = await call("/v1/tiles.json", env);
    expect(await tj.json()).toMatchObject({ vector_layers: [{ id: "water" }] });
    expect(own.gets).toHaveLength(0);
  });

  it("answers exactly what it answers without it", async () => {
    const data = archive("same");
    const fill = () =>
      new StubBucket()
        .put(KEY, data, "e1")
        .put("sprites/light.json", '{"icon":{}}', "s1");
    const alone = makeEnv(fill());
    const through = makeEnv(new StubBucket(), {
      STORAGE: near(fill()).binding,
    });
    for (const path of [
      "/v1/tiles/2/1/1.mvt",
      "/v1/tiles/2/3/3.mvt",
      "/v1/tiles/9/1/1.mvt",
      "/v1/tiles.json",
      "/v1/sprites/light.json",
    ]) {
      const a = await call(path, alone);
      const b = await call(path, through);
      expect(b.status, path).toBe(a.status);
      expect(Object.fromEntries(b.headers), path).toEqual(
        Object.fromEntries(a.headers),
      );
      expect(await b.text(), path).toBe(await a.text());
    }
    const not = { headers: { "If-None-Match": '"s1"' } };
    expect((await call("/v1/sprites/light.json", through, not)).status).toBe(
      304,
    );
  });

  it("falls back to the bucket when it fails, and stops asking", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { binding, fetch } = always(
      async () => new Response("down", { status: 503 }),
    );
    for (let i = 0; i < 4; i++) {
      const env = makeEnv(bucketWith("own", "e1"), { STORAGE: binding });
      const res = await call("/v1/tiles/2/1/1.mvt", env);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("own-b");
    }
    // Five failures open its breaker: later requests go straight to R2.
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("falls back when it never answers", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const binding = {
      fetch: (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          init.signal!.addEventListener("abort", () =>
            reject(new Error("timed out")),
          );
        }),
    } as unknown as Fetcher;
    const env = makeEnv(bucketWith("own", "e1"), {
      STORAGE: binding,
      STORAGE_TIMEOUT_MS: "100",
    });
    const res = await call("/v1/tiles/2/1/1.mvt", env);
    expect(await res.text()).toBe("own-b");
  });

  it("falls back when the two disagree about the archive", async () => {
    const own = bucketWith("own", "e1");
    const { binding } = always(async () =>
      Response.json({ error: "replaced" }, { status: 409 }),
    );
    const res = await call(
      "/v1/tiles/2/1/1.mvt",
      makeEnv(own, { STORAGE: binding }),
    );
    expect(await res.text()).toBe("own-b");
  });

  it("still counts and limits every miss before asking it", async () => {
    const { binding, paths } = near(bucketWith("one", "e1"));
    const points: unknown[] = [];
    const env = makeEnv(bucketWith("own", "e1"), {
      STORAGE: binding,
      RATE_LIMITER: { limit: async () => ({ success: false }) },
      USAGE: {
        writeDataPoint: (p: unknown) => void points.push(p),
      } as unknown as AnalyticsEngineDataset,
    });
    const res = await call("/v1/tiles/2/1/1.mvt", env, {
      headers: { "CF-Connecting-IP": "203.0.113.9" },
    });
    expect(res.status).toBe(429);
    expect(points).toHaveLength(1);
    expect(paths.filter((p) => p.startsWith("/tile/"))).toHaveLength(0);
  });
});

describe("a data centre that holds nothing", () => {
  const MANIFEST = JSON.stringify({ version: 3, grid_zoom: 6, regions: [] });
  const START = startPath({
    key: KEY,
    version: "",
    pointer: "tiles/current.json",
    manifest: "tiles/regions.json",
  });
  const NEW_KEY = "tiles/next.pmtiles";
  const cold = (bucket: StubBucket, extra: Partial<Env> = {}) => {
    const own = new StubBucket();
    const { binding, paths } = near(bucket);
    const env = makeEnv(own, {
      STORAGE: binding,
      EDGE_CACHE: "on",
      // Its own version and pointer, so no other test's entries are found.
      TILES_VERSION: crypto.randomUUID(),
      TILES_POINTER_KEY: `tiles/p-${crypto.randomUUID()}.json`,
      MANIFEST_KEY: `tiles/m-${crypto.randomUUID()}.json`,
      ...extra,
    });
    return { own, paths, env };
  };

  it("gets the pointer, manifest, header and metadata in one answer", async () => {
    const bucket = bucketWith("one", "e1").put("tiles/regions.json", MANIFEST);
    const res = await ask(START, makeEnv(bucket));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("max-age=20,");
    const start = unpackStart(await res.arrayBuffer())!;
    expect(start).toMatchObject({
      pointer: null,
      manifest: MANIFEST,
      key: KEY,
      etag: "e1",
    });
    expect(new TextDecoder().decode(start.metadata!.data)).toBe(
      '{"vector_layers":[{"id":"water","fields":{}}]}',
    );
  });

  it("gets the archive the pointer names, not TILES_KEY", async () => {
    const pointer = JSON.stringify({ key: NEW_KEY, version: "v9" });
    const bucket = bucketWith("old", "e1")
      .put(NEW_KEY, archive("new"), "e2")
      .put("tiles/current.json", pointer);
    const start = unpackStart(
      await (await ask(START, makeEnv(bucket))).arrayBuffer(),
    )!;
    expect(start).toMatchObject({ pointer, manifest: null, etag: "e2" });
    expect(start.key).toBe(NEW_KEY);
    bucket.put("tiles/current.json", "not json");
    expect((await ask(START, makeEnv(bucket))).status).toBe(409);
  });

  it("refuses keys that are not the map's", async () => {
    const env = makeEnv(bucketWith("one", "e1"));
    for (const over of [
      { key: "private/x.pmtiles" },
      { pointer: "private/x.json" },
      { manifest: "tiles/test.pmtiles" },
    ]) {
      const path = startPath({
        key: KEY,
        version: "",
        pointer: "tiles/current.json",
        manifest: "tiles/regions.json",
        ...over,
      });
      expect((await ask(path, env)).status).toBe(400);
    }
  });

  it("answers the TileJSON after one trip, and the first tile after two", async () => {
    const tj = cold(bucketWith("one", "e1"));
    const res = await call("/v1/tiles.json", tj.env);
    expect(await res.json()).toMatchObject({
      vector_layers: [{ id: "water" }],
    });
    expect(tj.paths.map((p) => p.split("?")[0])).toEqual(["/start"]);
    expect(tj.own.gets).toHaveLength(0);

    const first = cold(bucketWith("one", "e1"));
    const tile = await call("/v1/tiles/2/1/1.mvt", first.env);
    expect(await tile.text()).toBe("one-b");
    expect(first.paths.map((p) => p.split("?")[0])).toEqual([
      "/start",
      "/tile/2/1/1",
    ]);
    expect(first.own.gets).toHaveLength(0);
  });

  it("reads one by one, as before, when that answer is no use", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const answer of [
      async () => new Response("down", { status: 503 }),
      async () => new Response("not a start", { status: 200 }),
      async () => Response.json({ error: "not_found" }, { status: 404 }),
    ]) {
      resetBreakers();
      const { binding } = always(async () => new Response("", { status: 503 }));
      let calls = 0;
      const once = {
        fetch: (url: string) =>
          calls++ === 0
            ? answer()
            : (binding.fetch as (u: string) => Promise<Response>)(url),
      } as unknown as Fetcher;
      const { env } = cold(new StubBucket(), {
        MAPS_BUCKET: bucketWith("own", "e1") as unknown as R2Bucket,
        STORAGE: once,
      });
      const res = await call("/v1/tiles/2/1/1.mvt", env);
      expect(await res.text()).toBe("own-b");
    }
  });

  it("packs and unpacks, and rejects anything else", () => {
    const start = {
      pointer: null,
      key: KEY,
      etag: "e1",
      header: enc("header").buffer as ArrayBuffer,
      metadata: { offset: 7, data: enc("meta").buffer as ArrayBuffer },
    };
    expect(unpackStart(packStart(start))).toEqual(start);
    const bare = { ...start, manifest: null, metadata: null };
    expect(unpackStart(packStart(bare))).toEqual(bare);
    expect(unpackStart(enc("nonsense").buffer as ArrayBuffer)).toBeNull();
    expect(unpackStart(new ArrayBuffer(0))).toBeNull();
  });
});

describe("preloading", () => {
  const world = {
    minZoom: 0,
    maxZoom: 14,
    minLon: -26,
    minLat: -48,
    maxLon: 155,
    maxLat: 38,
  };

  it("covers the overview, and Harare down to street level", () => {
    const list = preloadTiles(world);
    const ids = new Set(list.map((t) => `${t.z}/${t.x}/${t.y}`));
    expect(ids.size).toBe(list.length);
    expect(ids).toContain("0/0/0");
    const [, lon, lat] = HOME.find(([name]) => name === "Harare")!;
    const n = 2 ** 14;
    const x = Math.floor(((lon + 180) / 360) * n);
    const y = Math.floor(
      ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n,
    );
    expect(ids).toContain(`14/${x}/${y}`);
    // Well inside the 10,000 calls one run may make.
    expect(list.length).toBeGreaterThan(500);
    expect(list.length).toBeLessThan(4000);
  });

  it("covers what a phone shows of a travel page's map", () => {
    const ids = new Set(preloadTiles(world).map((t) => `${t.z}/${t.x}/${t.y}`));
    // What the first visitor in Harare asked for on Nyanga's page.
    for (const x of [1209, 1210, 1211]) {
      for (const y of [1129, 1130]) expect(ids).toContain(`11/${x}/${y}`);
    }
  });

  it("asks for exactly what the public Worker will ask for", async () => {
    const bucket = bucketWith("one", "e1");
    const preloaded = await preloadPaths(makeEnv(bucket));
    const { binding, paths } = near(bucket);
    const env = makeEnv(new StubBucket(), { STORAGE: binding });
    await call("/v1/tiles.json", env);
    await call("/v1/tiles/0/0/0.mvt", env);
    expect(paths.length).toBeGreaterThan(2);
    for (const path of paths) expect(preloaded).toContain(path);
  });

  it("follows a replaced archive at once", async () => {
    const bucket = bucketWith("old", "e1");
    const env = makeEnv(bucket);
    const run = async () =>
      (await preloadPaths(env)).filter((p) => p.startsWith("/tile/"));
    expect((await run()).every((p) => p.endsWith("etag=e1"))).toBe(true);
    bucket.put(KEY, archive("a-new-archive"), "e2");
    const after = await run();
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((p) => p.endsWith("etag=e2"))).toBe(true);
  });

  it("follows the live pointer, or lists the archive it is given", async () => {
    const next = "tiles/basemap/20261220-run.pmtiles";
    const later = "tiles/basemap/20261227-run.pmtiles";
    const env = makeEnv(
      bucketWith("old", "e1")
        .put(next, archive("next"), "e2")
        .put(later, archive("later"), "e3")
        .put(
          "tiles/current.json",
          JSON.stringify({ key: next, version: "20261220" }),
          "p1",
        ),
    );
    const tile = (key: string, etag: string) =>
      tilePath({ key, etag, z: 0, x: 0, y: 0 });
    const live = await preloadPaths(env);
    expect(live).toContain(tile(next, "e2"));
    expect(live).toContain(objectPath("tiles/current.json"));
    expect(await preloadPaths(env, later)).toContain(tile(later, "e3"));
  });

  it("counts how each call went, and carries on when some fail", async () => {
    let n = 0;
    const seen = await loadAll(["/a", "/b", "/c", "/d"], async () => {
      n += 1;
      if (n === 1) throw new Error("no");
      if (n === 2) return new Response(null, { status: 503 });
      return new Response(null, {
        headers: { "Cf-Cache-Status": n === 3 ? "HIT" : "MISS" },
      });
    });
    expect(seen).toMatchObject({
      tiles: 4,
      failed: 1,
      http_503: 1,
      hit: 1,
      miss: 1,
    });
    expect(seen.hit_ms).toBeGreaterThanOrEqual(0);
  });

  it("loads the whole list from a region, and says where it ran", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const env = makeEnv(bucketWith("one", "e1"));
    const expected = await preloadPaths(env);
    const asked: string[] = [];
    const STORAGE = {
      fetch: async (url: string) => {
        const { pathname, search } = new URL(url);
        if (pathname !== "/preload") asked.push(pathname + search);
        return storage.fetch!(
          new Request(url) as never,
          env,
          {} as ExecutionContext,
        );
      },
    } as unknown as Fetcher;
    const res = await runRegion(
      { STORAGE, SELF: STORAGE, REGION: "johannesburg" },
      async () => "JNB",
    );
    expect(res.status).toBe(200);
    expect(asked.sort()).toEqual([...expected].sort());
    const line = log.mock.calls
      .map(([text]) => String(text))
      .find((text) => text.includes("maps.preload"))!;
    expect(JSON.parse(line)).toMatchObject({
      event: "maps.preload",
      region: "johannesburg",
      colo: "JNB",
      tiles: expected.length,
    });
  });

  it("only starts a region's run from its schedule, and reports a failure", async () => {
    const calls: string[] = [];
    const self = (status: number) =>
      ({
        fetch: async (url: string, init: RequestInit) => {
          calls.push(`${init.method} ${new URL(url).pathname}`);
          return new Response(null, { status });
        },
      }) as unknown as Fetcher;
    const start = (status: number) =>
      region.scheduled({} as ScheduledController, {
        STORAGE: self(500),
        SELF: self(status),
        REGION: "europe",
      });
    await start(200);
    expect(calls).toEqual(["POST /preload"]);
    await expect(start(503)).rejects.toThrow("europe");
  });
});
