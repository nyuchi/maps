import { env as workerEnv } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILDS_URL, buildUrl, cellSamples } from "../src/refresh/policy";
import { tileId } from "../src/refresh/pmtiles";
import { refreshRegion, removeReplaced } from "../src/refresh/regions";
import type { StepRunner } from "../src/refresh/run";
import { TilesWorkflow } from "../src/refresh/workflow";
import { cellBbox, parseCell } from "../src/regions/grid";
import { parseManifest, type Manifest } from "../src/regions/manifest";
import type { Env } from "../src/types";
import { StubBucket, call, gzip, makeEnv } from "./helpers";
import { buildArchive } from "./refresh-fixtures";

// Stored regions follow the main map to a newer build, each on its own. The
// real Workflow class and the real ledger run here over an in-memory bucket
// and a made-up planet build: no network and no live map.

const CELL = "6/30/24"; // Lisbon
const OTHER = "6/18/24"; // New York to Washington
const OLD = "20261127";
const MAIN = "20261227";
const NEW = "20270102";
const keyOf = (cell: string, build: string): string =>
  `tiles/regions/${cell.replace(/\//g, "-")}-${build}.pmtiles`;
const DAY = 86_400_000;
const CAPS = {
  minTiles: 1,
  ipCellsPerDay: 50,
  ipHitsPerDay: 300,
  newCellsPerDay: 40,
  maxPending: 100,
  upstreamPerDay: 1,
};
const bucket = workerEnv.MAPS_BUCKET;
const sampled = (cell: string) =>
  cellSamples(cell, cellBbox(parseCell(cell)!), 14);

function wenv(): Env {
  return makeEnv(new StubBucket(), {
    MAPS_BUCKET: bucket,
    DEMAND: workerEnv.DEMAND,
    ONDEMAND_REGIONS: "on",
    MANIFEST_TTL_SECONDS: "0",
    LEDGER_NAME: `refresh-${crypto.randomUUID()}`,
  });
}
const ledger = (env: Env) =>
  env.DEMAND!.get(env.DEMAND!.idFromName(env.LEDGER_NAME!));

/** An archive holding each cell's sample tiles, filled with `word`. */
async function archive(cells: string[], word: string, times = 60) {
  const tiles = new Map<number, Uint8Array>();
  for (const t of cells.flatMap(sampled)) {
    const text = `${word} ${t.z}/${t.x}/${t.y} `;
    // Hard to compress, and the same on every call: a file keeps its bytes.
    let seed = t.x * 31 + t.y;
    const noise = Array.from(
      { length: times * 10 },
      () => (seed = (seed * 1103515245 + 12345) % 2147483648) % 256,
    ).join();
    tiles.set(
      tileId(t.z, t.x, t.y),
      await gzip(new TextEncoder().encode(text + noise)),
    );
  }
  return tiles;
}

const planets = new Map<string, Uint8Array>();
async function planet(build: string, cells: string[], times?: number) {
  planets.set(build, await buildArchive(await archive(cells, build, times)));
}

/** builds.json and range reads, as build.protomaps.com answers them. */
function stubNet(): void {
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (input === BUILDS_URL) {
      return Response.json(
        [...planets.keys()].map((b) => ({
          key: `${b}.pmtiles`,
          version: "4.14.0",
          size: 1,
        })),
      );
    }
    for (const [build, bytes] of planets) {
      if (input !== buildUrl(build)) continue;
      const headers = { ETag: `"planet-${build}"` };
      if (init?.method === "HEAD") return new Response(null, { headers });
      const range = new Headers(init?.headers).get("Range");
      const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range!)!;
      return new Response(bytes.slice(Number(a), Number(b) + 1), {
        status: 206,
        headers,
      });
    }
    throw new Error(`unexpected fetch of ${input}`);
  });
}

const plain: StepRunner = (_name, fn) => fn();

/** One run of the half-hourly job; `names` collects its steps. */
async function run(env: Env, names: string[] = []) {
  // The runtime alone can construct a Workflow; its methods need only `env`.
  const flow = Object.create(TilesWorkflow.prototype, {
    env: { value: env },
  }) as TilesWorkflow;
  const step = {
    do: async (name: string, _c: unknown, fn: () => Promise<unknown>) => {
      names.push(name);
      return fn();
    },
    sleep: async () => {},
  };
  return (await flow.run(
    { payload: { mode: "regions" }, instanceId: crypto.randomUUID() } as never,
    step as never,
  )) as Record<string, unknown>;
}

/** Store a cell at `build` the way a visitor's demand does. */
async function store(env: Env, cell: string, build: string) {
  const stub = ledger(env);
  await stub.record({ cell, tile: "8/1/1", client: cell }, CAPS);
  const claim = await stub.claim(600);
  const key = keyOf(cell, build);
  const { x, y } = parseCell(cell)!;
  expect(claim?.cell).toBe(`6/${x}/${y}`);
  const [minLon, minLat, maxLon, maxLat] = cellBbox({ x, y });
  const bytes = await buildArchive(await archive([cell], build));
  // buildArchive writes the planet's bounds; a stored cell has its own.
  const view = new DataView(bytes.buffer);
  [minLon, minLat, maxLon, maxLat].forEach((v, i) =>
    view.setInt32(102 + i * 4, Math.round(v * 1e7), true),
  );
  await bucket.put(key, bytes);
  const done = await stub.complete({ lease: claim!.lease, cell, key, build });
  expect(done).toMatchObject({ ok: true });
}

const point = (build: string) =>
  bucket.put(
    "tiles/current.json",
    JSON.stringify({ key: "tiles/main.pmtiles", version: `b${build}`, build }),
  );

async function manifest(): Promise<Manifest> {
  const o = await bucket.get("tiles/regions.json");
  return parseManifest(await o!.text())!;
}
const keys = async () => (await manifest()).regions.map((r) => r.key);

async function served(env: Env, cell: string): Promise<string> {
  const t = sampled(cell).at(-1)!;
  const res = await call(`/v1/tiles/${t.z}/${t.x}/${t.y}.mvt`, env);
  expect(res.status).toBe(200);
  const body = res.body!.pipeThrough(new DecompressionStream("gzip"));
  return (await new Response(body).text()).split(" ")[0]!;
}

beforeEach(async () => {
  planets.clear();
  const listed = await bucket.list();
  await Promise.all(listed.objects.map((o) => bucket.delete(o.key)));
  await bucket.put(
    "tiles/main.pmtiles",
    await buildArchive(await archive(["6/37/35"], "main")),
  );
  await bucket.put(
    "tiles/regions.json",
    JSON.stringify({
      version: 1,
      grid_zoom: 6,
      updated: "",
      primary: { cells: ["6/37/35"] },
      regions: [],
    }),
  );
  stubNet();
});
afterEach(() => vi.unstubAllGlobals());

describe(
  "stored regions follow the weekly refresh",
  { timeout: 30_000 },
  () => {
    it("moves an old region to the newest build, and then has nothing to do", async () => {
      const env = wenv();
      await store(env, CELL, OLD);
      await point(MAIN);
      await planet(NEW, [CELL]);
      expect(await served(env, CELL)).toBe(OLD);

      expect(await run(env)).toMatchObject({ refreshed: [CELL], removed: 0 });

      expect(await manifest()).toMatchObject({
        upstream: { url: buildUrl(NEW), build: NEW },
        primary: { cells: ["6/37/35"] },
        regions: [{ cell: CELL, key: keyOf(CELL, NEW), build: NEW }],
      });
      expect(await served(env, CELL)).toBe(NEW);
      // The old file stays for a while: a kept manifest may still name it.
      expect(await bucket.head(keyOf(CELL, OLD))).not.toBeNull();
      expect((await bucket.list({ prefix: "tiles/tmp/" })).objects).toEqual([]);

      const names: string[] = [];
      expect(await run(env, names)).toEqual({ skipped: "no cells queued" });
      expect(names).toEqual([
        "look for queued cells",
        "find a region to refresh 0",
      ]);
    });

    it("waits for the main map: no newer main build, no refresh", async () => {
      const env = wenv();
      await store(env, CELL, MAIN);
      await planet(NEW, [CELL]);
      await run(env); // no pointer at all
      await point(MAIN);
      await run(env);
      expect(await keys()).toEqual([keyOf(CELL, MAIN)]);
    });

    it("builds the places people are waiting for first", async () => {
      const env = wenv();
      await store(env, CELL, OLD);
      await point(MAIN);
      await planet(NEW, [CELL, OTHER]);
      await ledger(env).record(
        { cell: OTHER, tile: "8/1/1", client: "b" },
        CAPS,
      );
      const names: string[] = [];
      expect(await run(env, names)).toMatchObject({
        built: [OTHER],
        refreshed: [CELL],
      });
      expect(names.indexOf(`publish cell ${OTHER}`)).toBeLessThan(
        names.indexOf("find a region to refresh 0"),
      );
      expect(names.filter((n) => n === "choose a build")).toHaveLength(2);
    });

    it("keeps the old data when a new archive fails its checks, and goes on with the next region", async () => {
      const env = wenv();
      await store(env, CELL, OLD);
      await store(env, OTHER, "20261224");
      await point(MAIN);
      const pointer = await (await bucket.get("tiles/current.json"))!.text();
      // Lisbon has lost most of its data in this build; New York has not.
      const tiles = await archive([OTHER], NEW);
      for (const [id, t] of await archive([CELL], NEW, 1)) tiles.set(id, t);
      planets.set(NEW, await buildArchive(tiles));

      expect(await run(env)).toMatchObject({
        refreshed: [OTHER],
        notRefreshed: [CELL],
      });
      expect((await keys()).sort()).toEqual(
        [keyOf(CELL, OLD), keyOf(OTHER, NEW)].sort(),
      );
      expect(await served(env, CELL)).toBe(OLD);
      // The main map's own switch is never touched from here.
      expect(await (await bucket.get("tiles/current.json"))!.text()).toBe(
        pointer,
      );
      // It is not queued as if somebody were waiting, nor given up for dead.
      expect(await ledger(env).state()).toMatchObject({
        pending: 0,
        building: 0,
        dead: 0,
        done: 2,
      });
      // Back-off: the next run leaves it alone.
      expect(await run(env)).toEqual({ skipped: "no cells queued" });
    });
  },
);

describe("a region that is switched and then not served", () => {
  it("goes back to the old archive, and waits for the next build", async () => {
    const env = wenv();
    await store(env, CELL, OLD);
    const stub = ledger(env);
    const claim = (await stub.claimRefresh(MAIN, 600))!;
    expect(claim).toMatchObject({
      cell: CELL,
      attempt: 1,
      live: { key: keyOf(CELL, OLD), build: OLD },
    });
    const old = await (await bucket.get(keyOf(CELL, OLD)))!.arrayBuffer();
    const deps = (smoke: () => Promise<string[]>) => ({
      ledger: stub,
      chooseBuild: async () => ({ build: NEW, etag: null }),
      extract: async (_b: unknown, key: string) => {
        await bucket.put(key, old);
      },
      inspect: async () => ({ problems: [], etag: "x", live: [] }),
      smoke,
      buildUrl,
    });
    const during: string[][] = [];
    const outcome = await refreshRegion(
      plain,
      deps(async () => {
        during.push(await keys());
        throw new Error("the API is down");
      }),
      claim,
    );
    expect(during).toEqual([[keyOf(CELL, NEW)]]);
    expect(outcome).toMatchObject({ ok: false, gaveUp: true });
    expect(await keys()).toEqual([keyOf(CELL, OLD)]);
    expect((await manifest()).regions[0]!.build).toBe(OLD);

    // Not tried again for this main build, but for the next one.
    const later = Date.now() + 3 * DAY;
    expect(await stub.claimRefresh(MAIN, 600, later)).toBeNull();
    const next = (await stub.claimRefresh("20270103", 600, later))!;
    expect(next.attempt).toBe(1);
    expect(
      await refreshRegion(
        plain,
        deps(async () => []),
        next,
      ),
    ).toEqual({
      ok: true,
      key: keyOf(CELL, NEW),
    });
    expect(await keys()).toEqual([keyOf(CELL, NEW)]);
    // The file the first try left is the live one now: never up for removal.
    expect(await stub.replacedBefore(Date.now() + 99 * DAY)).toEqual([
      keyOf(CELL, OLD),
    ]);
  });
});

describe("the ledger's refresh list", () => {
  it("gives a region to one run at a time, and gives up after four tries", async () => {
    const env = wenv();
    await store(env, CELL, OLD);
    const stub = ledger(env);
    let now = Date.now();
    for (let attempt = 1; attempt <= 4; attempt++) {
      const claim = (await stub.claimRefresh(MAIN, 600, now))!;
      expect(claim.attempt).toBe(attempt);
      expect(await stub.claimRefresh(MAIN, 600, now)).toBeNull();
      const r = await stub.failRefresh(
        {
          lease: claim.lease,
          cell: CELL,
          key: keyOf(CELL, NEW),
          build: NEW,
          error: "boom",
        },
        now,
      );
      expect(r).toEqual({ ok: true, gaveUp: attempt === 4 });
      now += 4 * 3_600_000;
    }
    expect(await stub.claimRefresh(MAIN, 600, now)).toBeNull();
    expect(await stub.claim(600, now)).toBeNull();
    expect(await keys()).toEqual([keyOf(CELL, OLD)]);
  });

  it("takes a lapsed lease back, and refuses the run that lost it", async () => {
    const env = wenv();
    await store(env, CELL, OLD);
    const stub = ledger(env);
    const now = Date.now();
    const lost = (await stub.claimRefresh(MAIN, 600, now))!;
    const held = (await stub.claimRefresh(MAIN, 600, now + 601_000))!;
    expect(held.attempt).toBe(2);
    await bucket.put(
      keyOf(CELL, NEW),
      await (await bucket.get(keyOf(CELL, OLD)))!.arrayBuffer(),
    );
    const input = { cell: CELL, key: keyOf(CELL, NEW), build: NEW };
    expect(await stub.completeRefresh({ ...input, lease: lost.lease })).toEqual(
      { ok: false, error: "lease_mismatch" },
    );
    const done = await stub.completeRefresh({ ...input, lease: held.lease });
    expect(done).toMatchObject({ ok: true });
    // A retried step changes nothing.
    expect(await stub.completeRefresh({ ...input, lease: held.lease })).toEqual(
      done,
    );
  });

  it("refuses a target that is not a build date", async () => {
    const env = wenv();
    await store(env, CELL, OLD);
    expect(await ledger(env).claimRefresh("", 600)).toBeNull();
    expect(await ledger(env).claimRefresh("latest", 600)).toBeNull();
  });
});

describe("removing replaced region files", () => {
  it("deletes only what it replaced, after the grace period, and nothing live", async () => {
    const env = wenv();
    await store(env, CELL, OLD);
    await point(MAIN);
    await planet(NEW, [CELL]);
    await run(env);
    // Not ours to remove: no refresh ever put it out of use.
    await bucket.put("tiles/regions/6-1-1-20260101.pmtiles", "x");
    const stub = ledger(env);
    const remove = (days: number, m: () => Promise<Manifest | null>) =>
      removeReplaced(plain, {
        ledger: {
          replacedBefore: (b) => Promise.resolve(stub.replacedBefore(b)),
          forgetReplaced: async (k) => stub.forgetReplaced(k),
        },
        manifest: m,
        deleteAll: (k) => bucket.delete(k),
        now: () => Date.now() + days * DAY,
      });
    expect(await remove(13, manifest)).toEqual([]);
    // With no manifest to compare against, nothing goes.
    expect(await remove(15, async () => null)).toEqual([]);
    // A manifest edited by hand back to the old file keeps it.
    const edited = await manifest();
    edited.regions[0]!.key = keyOf(CELL, OLD);
    expect(await remove(15, async () => edited)).toEqual([]);
    expect(await remove(15, manifest)).toEqual([keyOf(CELL, OLD)]);
    expect(await remove(15, manifest)).toEqual([]);
    const left = (await bucket.list({ prefix: "tiles/regions/" })).objects;
    expect(left.map((o) => o.key)).toEqual([
      "tiles/regions/6-1-1-20260101.pmtiles",
      keyOf(CELL, NEW),
    ]);
  });
});
