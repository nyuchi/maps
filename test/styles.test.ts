import { describe, expect, it } from "vitest";
import { CREDITS } from "../src/credits";
import { SATELLITE_EVERYWHERE_ZOOM } from "../src/styles";
import { StubBucket, call, makeEnv } from "./helpers";

const env = () => makeEnv(new StubBucket());
const BASE = "https://maps.nyuchi.com";

function urlsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (/^https?:\/\//.test(value)) out.push(value);
  } else if (Array.isArray(value)) {
    value.forEach((v) => urlsIn(v, out));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach((v) => urlsIn(v, out));
  }
  return out;
}

describe("GET /v1/styles/{name}.json", () => {
  // [style, the icon sheet it uses]
  for (const [name, sprite] of [
    ["light", "light"],
    ["dark", "dark"],
    ["satellite", "dark"],
    ["terrain", "light"],
  ] as const) {
    describe(name, () => {
      it("is a MapLibre style that points at our own tiles, glyphs and sprite", async () => {
        const res = await call(`/v1/styles/${name}.json`, env());
        expect(res.status).toBe(200);
        expect(res.headers.get("ETag")).toBeTruthy();
        const style = (await res.json()) as Record<string, any>;
        expect(style.version).toBe(8);
        expect(style.sources.protomaps).toEqual({
          type: "vector",
          url: `${BASE}/v1/tiles.json`,
        });
        expect(style.glyphs).toBe(`${BASE}/v1/fonts/{fontstack}/{range}.pbf`);
        expect(style.sprite).toBe(`${BASE}/v1/sprites/${sprite}`);
        expect(style.layers.length).toBeGreaterThan(10);
      });

      it("references no host other than our own", async () => {
        const style = await (
          await call(`/v1/styles/${name}.json`, env())
        ).json();
        const foreign = urlsIn(style).filter((u) => !u.startsWith(BASE));
        expect(foreign).toEqual([]);
      });

      it("carries no credit text: the TileJSON is the one source", async () => {
        const text = await (
          await call(`/v1/styles/${name}.json`, env())
        ).text();
        for (const c of CREDITS) expect(text).not.toContain(c.text);
        expect(text).not.toContain('"attribution"');
      });
    });
  }

  const style = async (name: string) =>
    (await (await call(`/v1/styles/${name}.json`, env())).json()) as any;

  it("satellite draws the wide picture under the detailed one, with no fills over them", async () => {
    const s = await style("satellite");
    expect(s.sources.satellite_everywhere.maxzoom).toBe(
      SATELLITE_EVERYWHERE_ZOOM,
    );
    const ids = s.layers.map((l: any) => l.id);
    expect(ids.slice(0, 3)).toEqual([
      "background",
      "satellite_everywhere",
      "satellite",
    ]);
    expect(s.layers.some((l: any) => l.type === "fill")).toBe(false);
    for (const id of ["roads_highway", "boundaries_country", "places_locality"])
      expect(ids).toContain(id);
  });

  it("terrain shades the hills below water, roads and names", async () => {
    const s = await style("terrain");
    expect(s.sources.terrain).toEqual({
      type: "raster-dem",
      url: `${BASE}/v1/sources/terrain/tiles.json`,
      encoding: "terrarium",
      tileSize: 512,
    });
    const ids = s.layers.map((l: any) => l.id);
    expect(ids.indexOf("hills")).toBe(ids.indexOf("water") - 1);
  });

  it("light and dark carry no source but the street map", async () => {
    for (const name of ["light", "dark"])
      expect(Object.keys((await style(name)).sources)).toEqual(["protomaps"]);
  });

  it("light and dark differ", async () => {
    const a = await (await call("/v1/styles/light.json", env())).text();
    const b = await (await call("/v1/styles/dark.json", env())).text();
    expect(a).not.toBe(b);
  });

  it("honours ?lang", async () => {
    const en = await (await call("/v1/styles/light.json", env())).text();
    const sn = await (
      await call("/v1/styles/light.json?lang=sn", env())
    ).text();
    expect(sn).not.toBe(en);
    expect(sn).toContain("name:sn");
  });

  it("answers 304 for a matching ETag", async () => {
    const first = await call("/v1/styles/dark.json", env());
    const res = await call("/v1/styles/dark.json", env(), {
      headers: { "If-None-Match": first.headers.get("ETag")! },
    });
    expect(res.status).toBe(304);
  });

  it("404s unknown styles and rejects bad input", async () => {
    expect((await call("/v1/styles/sepia.json", env())).status).toBe(404);
    expect((await call("/v1/styles/light", env())).status).toBe(404);
    expect((await call("/v1/styles/..%2Fsecret.json", env())).status).toBe(404);
    expect((await call("/v1/styles/light.json?lang=EN;x", env())).status).toBe(
      400,
    );
  });
});
