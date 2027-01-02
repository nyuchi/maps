import { describe, expect, it } from "vitest";
import { buildDate } from "../src/coverage";
import { StubBucket, call, makeEnv } from "./helpers";

// GET /coverage.json: what is stored in full and how old its data is, from the
// two objects that decide where a tile is read.

const pointer = JSON.stringify({
  key: "tiles/basemap/20261227-abc.pmtiles",
  version: "b20261227-abc",
  build: "20261227",
});
const manifest = JSON.stringify({
  version: 9,
  grid_zoom: 6,
  updated: "2027-01-01T22:48:06.675Z",
  regions: [
    {
      cell: "6/30/24",
      key: "tiles/regions/6-30-24-20261127.pmtiles",
      build: "20261127",
      bytes: 242703234,
      maxzoom: 14,
      built: "2026-11-28T09:16:49.369Z",
    },
  ],
});
const on = { ONDEMAND_REGIONS: "on", DEMAND: {} as never };
const stored = () =>
  new StubBucket()
    .put("tiles/current.json", new TextEncoder().encode(pointer))
    .put("tiles/regions.json", new TextEncoder().encode(manifest));

describe("GET /coverage.json", () => {
  it("gives the date of the main map and of every added area, and no file names", async () => {
    const res = await call("/coverage.json", makeEnv(stored(), on));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await res.json()).toEqual({
      main: { build: "2026-12-27" },
      added: [{ tile: "6/30/24", build: "2026-11-27", bytes: 242703234 }],
    });
    const again = await call("/coverage.json", makeEnv(stored(), on), {
      headers: { "If-None-Match": res.headers.get("ETag")! },
    });
    expect(again.status).toBe(304);
  });

  it("names no added area while on-demand regions are off", async () => {
    const res = await call("/coverage.json", makeEnv(stored()));
    expect(await res.json()).toEqual({
      main: { build: "2026-12-27" },
      added: [],
    });
  });

  it("says it does not know when nothing says so", async () => {
    const res = await call("/coverage.json", makeEnv(new StubBucket(), on));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ main: { build: null }, added: [] });
  });

  it("takes only a whole date from a build name", () => {
    expect(buildDate("20261227")).toBe("2026-12-27");
    for (const bad of [undefined, "", "b1", "202612270"])
      expect(buildDate(bad)).toBeNull();
  });
});
