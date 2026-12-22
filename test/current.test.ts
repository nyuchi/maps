import { describe, expect, it } from "vitest";
import { parsePointer } from "../src/current";
import {
  StubBucket,
  buildPmtiles,
  call,
  gzip,
  makeCtx,
  makeEnv,
} from "./helpers";

const OLD = new TextEncoder().encode("old-archive-tile");
const NEW = new TextEncoder().encode("new-archive-tile");

async function archive(data: Uint8Array): Promise<Uint8Array> {
  return buildPmtiles(
    [
      { z: 0, x: 0, y: 0, data: await gzip(data) },
      { z: 2, x: 1, y: 1, data: await gzip(data) },
    ],
    { tileCompression: 2, tileType: 1, maxZoom: 3 },
  );
}

/** The var-named archive (tiles/test.pmtiles) and a refreshed one. */
async function bucket(): Promise<StubBucket> {
  return new StubBucket()
    .put("tiles/test.pmtiles", await archive(OLD), "old1")
    .put("tiles/basemap/20261220.pmtiles", await archive(NEW), "new1");
}

const pointer = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    key: "tiles/basemap/20261220.pmtiles",
    version: "b20261220",
    build: "20261220",
    updated: "2026-12-21T03:40:00Z",
    previous: { key: "tiles/test.pmtiles", version: "2" },
    ...over,
  });

async function tileText(res: Response): Promise<string> {
  const stream = res.body!.pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

describe("live-archive pointer", () => {
  it("uses TILES_KEY when there is no pointer (unchanged behaviour)", async () => {
    const b = await bucket();
    const res = await call("/v1/tiles/2/1/1.mvt", makeEnv(b));
    expect(res.status).toBe(200);
    expect(await tileText(res)).toBe("old-archive-tile");
  });

  it("serves the archive the pointer names", async () => {
    const b = (await bucket()).put("tiles/current.json", pointer());
    const res = await call("/v1/tiles/2/1/1.mvt", makeEnv(b));
    expect(res.status).toBe(200);
    expect(await tileText(res)).toBe("new-archive-tile");
    expect(res.headers.get("ETag")).toContain("new1");
    const tj = await call("/v1/tiles.json", makeEnv(b));
    expect(tj.status).toBe(200);
  });

  it("keys the edge cache by the pointer's version", async () => {
    const b = await bucket();
    const { ctx, settle } = makeCtx();
    const path = "/v1/tiles/2/1/1.mvt";
    // Each side reads its own pointer key: the data centre's copy of a
    // pointer is shared by every binding (see the test after this one).
    const env = makeEnv(b, {
      EDGE_CACHE: "on",
      TILES_VERSION: "v-ptr-1",
      TILES_POINTER_KEY: "tiles/none-1.json",
    });
    expect(await tileText(await call(path, env, undefined, ctx))).toBe(
      "old-archive-tile",
    );
    await settle();
    // A switch: a fresh bucket binding (a fresh isolate's view) with a
    // pointer. The cached old tile must not be served under the new version.
    const b2 = (await bucket()).put(
      "tiles/current-2.json",
      pointer({ version: "v-ptr-2" }),
    );
    const env2 = makeEnv(b2, {
      EDGE_CACHE: "on",
      TILES_VERSION: "v-ptr-1",
      TILES_POINTER_KEY: "tiles/current-2.json",
    });
    const res = await call(path, env2, undefined, ctx);
    expect(await tileText(res)).toBe("new-archive-tile");
  });

  it("keeps the pointer in the data centre's cache, not one R2 read per isolate", async () => {
    const key = "tiles/current-edge.json";
    const path = "/v1/tiles/2/1/1.mvt";
    const first = (await bucket()).put(key, pointer({ version: "edge-1" }));
    const one = makeCtx();
    const env1 = makeEnv(first, { EDGE_CACHE: "on", TILES_POINTER_KEY: key });
    expect(await tileText(await call(path, env1, undefined, one.ctx))).toBe(
      "new-archive-tile",
    );
    await one.settle();
    // A fresh binding (another isolate) finds the stored copy and does not
    // read the pointer object at all.
    let other = await bucket();
    let env2 = makeEnv(other, { EDGE_CACHE: "on", TILES_POINTER_KEY: key });
    for (let i = 0; i < 50; i++) {
      other = await bucket();
      env2 = makeEnv(other, { EDGE_CACHE: "on", TILES_POINTER_KEY: key });
      await call(path, env2);
      if (!other.gets.some((g) => g.key === key)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(other.gets.some((g) => g.key === key)).toBe(false);
    expect(
      other.gets.some((g) => g.key === "tiles/basemap/20261220.pmtiles"),
    ).toBe(true);
  });

  it("falls back to the vars when the pointer is invalid", async () => {
    const b = (await bucket()).put("tiles/current.json", "{not json");
    const res = await call("/v1/tiles/2/1/1.mvt", makeEnv(b));
    expect(await tileText(res)).toBe("old-archive-tile");
  });

  it("holds the pointer in memory: a rewrite is not read again at once", async () => {
    const b = (await bucket()).put("tiles/current.json", pointer());
    const env = makeEnv(b);
    expect(await tileText(await call("/v1/tiles/2/1/1.mvt", env))).toBe(
      "new-archive-tile",
    );
    // Same bucket binding (same isolate): the held pointer is reused for up
    // to a minute, so a broken rewrite does not reach this request.
    b.put("tiles/current.json", "garbage");
    expect(await tileText(await call("/v1/tiles/0/0/0.mvt", env))).toBe(
      "new-archive-tile",
    );
  });

  it("serves the vars' archive when the pointer read fails", async () => {
    const b = (await bucket()).put("tiles/current.json", pointer());
    b.failNext = new Error("R2 hiccup");
    b.failKey = "tiles/current.json";
    const res = await call("/v1/tiles/2/1/1.mvt", makeEnv(b));
    expect(res.status).toBe(200);
    expect(await tileText(res)).toBe("old-archive-tile");
  });

  it("honours TILES_POINTER_KEY", async () => {
    const b = (await bucket()).put("tiles/other.json", pointer());
    const res = await call(
      "/v1/tiles/2/1/1.mvt",
      makeEnv(b, { TILES_POINTER_KEY: "tiles/other.json" }),
    );
    expect(await tileText(res)).toBe("new-archive-tile");
  });
});

describe("parsePointer", () => {
  it("accepts a well-formed pointer and keeps previous", () => {
    expect(parsePointer(pointer())).toEqual({
      key: "tiles/basemap/20261220.pmtiles",
      version: "b20261220",
      build: "20261220",
      updated: "2026-12-21T03:40:00Z",
      previous: { key: "tiles/test.pmtiles", version: "2" },
    });
  });

  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["no key", JSON.stringify({ version: "1" })],
    ["no version", JSON.stringify({ key: "tiles/a.pmtiles" })],
    ["a key outside tiles/", pointer({ key: "fonts/a.pmtiles" })],
    ["a non-.pmtiles key", pointer({ key: "tiles/a.json" })],
    ["a parent segment", pointer({ key: "tiles/../a.pmtiles" })],
    ["an absolute key", pointer({ key: "/tiles/a.pmtiles" })],
    ["an empty version", pointer({ version: "" })],
    ["a version with a space", pointer({ version: "a b" })],
    ["a version with &", pointer({ version: "a&r=x" })],
  ])("rejects %s", (_name, text) => {
    expect(parsePointer(text)).toBeNull();
  });

  it("drops an invalid previous but keeps the live archive", () => {
    const p = parsePointer(pointer({ previous: { key: "x" } }));
    expect(p?.key).toBe("tiles/basemap/20261220.pmtiles");
    expect(p?.previous).toBeUndefined();
  });
});
