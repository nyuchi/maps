import { describe, expect, it } from "vitest";
import { hostOf, identifyCaller, routeGroup, statusClass } from "../src/usage";
import { StubBucket, buildPmtiles, call, makeEnv } from "./helpers";

const bucket = () =>
  new StubBucket().put(
    "tiles/test.pmtiles",
    buildPmtiles([{ z: 0, x: 0, y: 0, data: new Uint8Array([1]) }]),
  );

/** Records data points the way the Analytics Engine binding receives them. */
class StubDataset {
  readonly points: AnalyticsEngineDataPoint[] = [];
  fail = false;
  writeDataPoint(point: AnalyticsEngineDataPoint): void {
    if (this.fail) throw new Error("dataset down");
    this.points.push(point);
  }
}

const PUBLIC = { "CF-Connecting-IP": "198.51.100.7" };

describe("identifyCaller", () => {
  const who = (path: string, headers: Record<string, string>) =>
    identifyCaller(path, new Headers(headers));

  it("labels the region builder by its path", () => {
    expect(
      who("/internal/v1/regions/claim", {
        ...PUBLIC,
        Authorization: "Bearer x",
      }),
    ).toEqual({ app: "region-builder", kind: "builder" });
  });

  it("uses a valid X-Nyuchi-App header first", () => {
    expect(
      who("/v1/tiles.json", {
        ...PUBLIC,
        "X-Nyuchi-App": " Economy-Dashboard ",
        Origin: "https://kweli.mukoko.com",
      }),
    ).toEqual({ app: "economy-dashboard", kind: "header" });
  });

  it("ignores a malformed X-Nyuchi-App header", () => {
    expect(
      who("/v1/tiles.json", {
        ...PUBLIC,
        "X-Nyuchi-App": "not a name!",
        Origin: "https://kweli.mukoko.com",
      }),
    ).toEqual({ app: "kweli.mukoko.com", kind: "site" });
  });

  it("names the Servers API by its credential header", () => {
    expect(
      who("/v1/tiles.json", { ...PUBLIC, "X-Nyuchi-Origin": "kid=a" }).app,
    ).toBe("servers-api");
  });

  it("names a site by its Origin host, else its Referer host", () => {
    expect(
      who("/v1/tiles/1/1/1.mvt", {
        ...PUBLIC,
        Origin: "https://kweli.mukoko.com",
      }),
    ).toEqual({ app: "kweli.mukoko.com", kind: "site" });
    expect(
      who("/v1/tiles/1/1/1.mvt", {
        ...PUBLIC,
        Referer: "https://www.example.org/some/page?user=42#x",
      }),
    ).toEqual({ app: "example.org", kind: "site" });
  });

  it("labels crawlers without keeping their User-Agent", () => {
    expect(
      who("/", {
        ...PUBLIC,
        "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1)",
      }),
    ).toEqual({ app: "crawler", kind: "crawler" });
  });

  it("treats a call with no CF-Connecting-IP as a service binding", () => {
    expect(who("/v1/tiles.json", {})).toEqual({
      app: "service-binding",
      kind: "service-binding",
    });
  });

  it("falls back to direct", () => {
    expect(
      who("/v1/tiles.json", { ...PUBLIC, "User-Agent": "curl/8" }),
    ).toEqual({ app: "direct", kind: "direct" });
  });
});

describe("hostOf", () => {
  it.each([
    ["https://Kweli.Mukoko.com/map", "kweli.mukoko.com"],
    ["https://www.nyuchi.com", "nyuchi.com"],
    ["http://localhost:3000", "local"],
    ["http://dev.localhost", "local"],
    ["http://192.168.1.20:8080/x", "local"],
    ["http://[::1]:3000", "local"],
    ["null", null],
    ["not a url", null],
    ["", null],
  ])("%s -> %s", (input, expected) => {
    expect(hostOf(input)).toBe(expected);
  });
});

describe("routeGroup and statusClass", () => {
  it.each([
    ["/v1/tiles/3/4/5.mvt", "tiles"],
    ["/v1/sources/places/tiles/3/4/5.mvt", "tiles"],
    ["/v1/tiles.json", "tilejson"],
    ["/v1/sources/places/tiles.json", "tilejson"],
    ["/v1/styles/light.json", "styles"],
    ["/v1/fonts/Noto%20Sans/0-255.pbf", "fonts"],
    ["/v1/sprites/light.png", "sprites"],
    ["/v1/nope", "v1-other"],
    ["/internal/v1/regions/state", "internal"],
    ["/health", "health"],
    ["/openapi.json", "openapi"],
    ["/embed/", "embed"],
    ["/", "page"],
  ])("%s -> %s", (path, group) => {
    expect(routeGroup(path)).toBe(group);
  });

  it("buckets statuses", () => {
    expect([200, 204, 304, 404, 429, 503].map(statusClass)).toEqual([
      "2xx",
      "2xx",
      "3xx",
      "4xx",
      "4xx",
      "5xx",
    ]);
  });
});

describe("usage middleware", () => {
  it("writes one data point with no personal data", async () => {
    const usage = new StubDataset();
    const res = await call(
      "/v1/tiles/0/0/0.mvt?token=secret",
      makeEnv(bucket(), { USAGE: usage as unknown as AnalyticsEngineDataset }),
      {
        headers: {
          ...PUBLIC,
          Origin: "https://kweli.mukoko.com",
          "User-Agent": "Mozilla/5.0",
        },
      },
    );
    expect(res.status).toBe(200);
    expect(usage.points).toEqual([
      {
        indexes: ["kweli.mukoko.com"],
        blobs: ["kweli.mukoko.com", "site", "tiles", "2xx"],
        doubles: [1],
      },
    ]);
    const written = JSON.stringify(usage.points);
    for (const secret of ["198.51.100.7", "secret", "Mozilla", "0/0/0"]) {
      expect(written).not.toContain(secret);
    }
  });

  it("records the final status of an error", async () => {
    const usage = new StubDataset();
    const res = await call(
      "/v1/tiles/0/0/0.mvt",
      makeEnv(new StubBucket(), {
        USAGE: usage as unknown as AnalyticsEngineDataset,
      }),
      { headers: PUBLIC },
    );
    expect(res.status).toBe(503);
    expect(usage.points[0]?.blobs).toEqual([
      "direct",
      "direct",
      "tiles",
      "5xx",
    ]);
  });

  it("does not count CORS preflights", async () => {
    const usage = new StubDataset();
    await call(
      "/v1/tiles.json",
      makeEnv(bucket(), { USAGE: usage as unknown as AnalyticsEngineDataset }),
      { method: "OPTIONS", headers: { ...PUBLIC, Origin: "https://a.test" } },
    );
    expect(usage.points).toEqual([]);
  });

  it("fails open: a broken dataset or none changes nothing", async () => {
    const usage = new StubDataset();
    usage.fail = true;
    const broken = await call(
      "/health",
      makeEnv(bucket(), { USAGE: usage as unknown as AnalyticsEngineDataset }),
    );
    const none = await call("/health", makeEnv(bucket()));
    expect(broken.status).toBe(200);
    expect(none.status).toBe(200);
    expect(await broken.json()).toEqual(await none.json());
  });
});
