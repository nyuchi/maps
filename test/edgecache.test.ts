import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetBreakers } from "../src/breaker";
import { archiveBytes, storeManifest, storedManifest } from "../src/edgecache";
import { loadManifest, needsManifest } from "../src/regions/manifest";
import type { Env } from "../src/types";
import { StubBucket, buildPmtiles, call, makeEnv } from "./helpers";

const enc = (text: string) => new TextEncoder().encode(text);
const TILE_A = "/v1/tiles/0/0/0.mvt";
const TILE_B = "/v1/tiles/2/1/1.mvt";

let counter = 0;
/** Each test gets its own archive version, so its own stored entries. */
const version = () => `edge-${(counter += 1)}-${crypto.randomUUID()}`;

const archive = (text: string) =>
  buildPmtiles(
    [
      { z: 0, x: 0, y: 0, data: enc(`${text}-a`) },
      { z: 2, x: 1, y: 1, data: enc(`${text}-b`) },
    ],
    { metadata: { vector_layers: [{ id: "water", fields: {} }] } },
  );

/** A new bucket binding is a new isolate as far as the in-memory caches go. */
const freshIsolate = (data: Uint8Array, etag: string) =>
  new StubBucket().put("tiles/test.pmtiles", data, etag);

const on = (bucket: StubBucket, v: string, extra: Partial<Env> = {}) =>
  makeEnv(bucket, { EDGE_CACHE: "on", TILES_VERSION: v, ...extra });

const headerReads = (bucket: StubBucket) =>
  bucket.gets.filter((g) => g.range?.offset === 0).length;

/** Resolves once the archive's header entry is in the cache. */
const headerStored = (env: Env) =>
  vi.waitFor(() =>
    archiveBytes(
      env,
      { key: "tiles/test.pmtiles", offset: 0, length: 16384 },
      () => Promise.reject(new Error("not stored yet")),
    ),
  );

beforeEach(() => resetBreakers());

describe("archive header and directories in the data centre's cache", () => {
  it("cost a second isolate nothing: only the tile itself is read", async () => {
    const v = version();
    const data = archive("one");
    const first = freshIsolate(data, "e1");
    expect((await call(TILE_A, on(first, v))).status).toBe(200);
    expect(headerReads(first)).toBe(1);

    await headerStored(on(first, v));
    const second = freshIsolate(data, "e1");
    const res = await call(TILE_B, on(second, v));
    expect(await res.text()).toBe("one-b");
    expect(second.gets).toHaveLength(1);
    expect(headerReads(second)).toBe(0);
  });

  it("are keyed by the archive's ETag once it is known", async () => {
    const env = on(new StubBucket(), version());
    const range = { key: "tiles/x.pmtiles", offset: 500, length: 3 };
    const load = (text: string) => async () => ({
      data: enc(text).buffer as ArrayBuffer,
      etag: text,
    });
    await archiveBytes(env, { ...range, etag: "v1" }, load("v1"));
    const again = await vi.waitFor(() =>
      archiveBytes(env, { ...range, etag: "v1" }, () =>
        Promise.reject(new Error("not stored yet")),
      ),
    );
    expect(again.etag).toBe("v1");
    expect(new TextDecoder().decode(again.data)).toBe("v1");
    const other = await archiveBytes(env, { ...range, etag: "v2" }, load("v2"));
    expect(new TextDecoder().decode(other.data)).toBe("v2");
  });

  it("answer the TileJSON without reading the bucket", async () => {
    const v = version();
    const data = archive("tj");
    const first = freshIsolate(data, "e1");
    const before = await (await call("/v1/tiles.json", on(first, v))).json();
    await vi.waitFor(async () => {
      const second = freshIsolate(data, "e1");
      const res = await call("/v1/tiles.json", on(second, v));
      expect(await res.json()).toEqual(before);
      expect(second.gets).toHaveLength(0);
    });
  });

  it("are replaced when the archive changed under the same key and version", async () => {
    const v = version();
    const old = freshIsolate(archive("old"), "e-old");
    await call(TILE_A, on(old, v));
    await headerStored(on(old, v));

    const replaced = freshIsolate(archive("brand-new-archive"), "e-new");
    const res = await call(TILE_B, on(replaced, v));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("brand-new-archive-b");
    expect(headerReads(replaced)).toBe(1);
  });

  it("let the TileJSON recover from a replaced archive on its own", async () => {
    const v = version();
    const old = freshIsolate(archive("old"), "e-old");
    // A tile read stores the header only, never the metadata block.
    await call(TILE_A, on(old, v));
    await headerStored(on(old, v));

    const replaced = freshIsolate(archive("brand-new-archive"), "e-new");
    const res = await call("/v1/tiles.json", on(replaced, v));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      vector_layers: [{ id: "water" }],
    });
  });

  it("are not used with EDGE_CACHE off", async () => {
    const v = version();
    const data = archive("off");
    const first = freshIsolate(data, "e1");
    await call(TILE_A, on(first, v));
    await headerStored(on(first, v));
    const second = freshIsolate(data, "e1");
    await call(TILE_B, makeEnv(second, { TILES_VERSION: v }));
    expect(headerReads(second)).toBe(1);
  });
});

describe("the regions manifest in the data centre's cache", () => {
  const manifest = (n: number) =>
    JSON.stringify({ version: n, grid_zoom: 6, regions: [] });
  const envFor = (bucket: StubBucket, key: string, ttl = "60") =>
    makeEnv(bucket, {
      EDGE_CACHE: "on",
      MANIFEST_KEY: key,
      MANIFEST_TTL_SECONDS: ttl,
    });
  const key = () => `tiles/regions-${version()}.json`;

  it("is read from the bucket once, then shared", async () => {
    const k = key();
    const first = new StubBucket().put(k, manifest(1));
    expect((await loadManifest(envFor(first, k))).manifest.version).toBe(1);
    await vi.waitFor(async () => {
      const second = new StubBucket().put(k, manifest(1));
      expect((await loadManifest(envFor(second, k))).manifest.version).toBe(1);
      expect(second.gets).toHaveLength(0);
    });
  });

  it("serves an old copy at once and fetches the new one behind it", async () => {
    const k = key();
    const bucket = new StubBucket().put(k, manifest(2));
    // A one-millisecond life makes any stored copy old.
    const env = envFor(bucket, k, "0.001");
    storeManifest(env, k, manifest(1));
    await vi.waitFor(async () =>
      expect(await storedManifest(env, k)).not.toBeNull(),
    );
    await new Promise((r) => setTimeout(r, 5));
    expect((await loadManifest(env)).manifest.version).toBe(1);
    await vi.waitFor(async () => {
      const stored = await storedManifest(env, k);
      expect(JSON.parse(stored!.text)).toMatchObject({ version: 2 });
    });
  });

  it("never replaces a good copy with an invalid one", async () => {
    const k = key();
    const bucket = new StubBucket().put(k, "{broken");
    const env = envFor(bucket, k, "0.001");
    storeManifest(env, k, manifest(1));
    await vi.waitFor(async () =>
      expect(await storedManifest(env, k)).not.toBeNull(),
    );
    await new Promise((r) => setTimeout(r, 5));
    await loadManifest(env);
    await vi.waitFor(() => expect(bucket.gets.length).toBeGreaterThan(0));
    const stored = await storedManifest(env, k);
    expect(JSON.parse(stored!.text)).toMatchObject({ version: 1 });
  });

  it("is always read from the bucket with a TTL of 0", async () => {
    const k = key();
    const bucket = new StubBucket().put(k, manifest(1));
    const env = envFor(bucket, k, "0");
    await loadManifest(env);
    await loadManifest(env);
    expect(bucket.gets).toHaveLength(2);
    expect(await storedManifest(env, k)).toBeNull();
  });

  it("is not needed below the grid zoom or past the deepest region", () => {
    expect([0, 5, 6, 14, 15].map(needsManifest)).toEqual([
      false,
      false,
      true,
      true,
      false,
    ]);
  });
});
