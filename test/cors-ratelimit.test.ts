import { describe, expect, it } from "vitest";
import { clientKey } from "../src/clientkey";
import { isOriginAllowed, parseAllowedOrigins } from "../src/cors";
import { StubBucket, buildPmtiles, call, makeCtx, makeEnv } from "./helpers";

const bucket = () =>
  new StubBucket().put(
    "tiles/test.pmtiles",
    buildPmtiles([{ z: 0, x: 0, y: 0, data: new Uint8Array([1]) }]),
  );

describe("isOriginAllowed", () => {
  const allowed = parseAllowedOrigins(
    " https://weather.mukoko.com/ , http://localhost:3000,https://*.nyuchi.com ,",
  );

  it("parses the list", () => {
    expect(allowed).toEqual([
      "https://weather.mukoko.com",
      "http://localhost:3000",
      "https://*.nyuchi.com",
    ]);
  });

  it("matches exactly and by subdomain wildcard", () => {
    expect(isOriginAllowed("https://weather.mukoko.com", allowed)).toBe(true);
    expect(isOriginAllowed("https://console.nyuchi.com", allowed)).toBe(true);
    expect(isOriginAllowed("https://a.b.nyuchi.com", allowed)).toBe(true);
  });

  it.each([
    "https://nyuchi.com", // apex is not a subdomain
    "https://evilnyuchi.com",
    "https://nyuchi.com.evil.test",
    "http://console.nyuchi.com", // wrong scheme
    "https://weather.mukoko.com.evil.test",
    "http://localhost:3001",
    "null",
  ])("rejects %s", (origin) => {
    expect(isOriginAllowed(origin, allowed)).toBe(false);
  });

  it("allows nothing when the var is empty", () => {
    expect(isOriginAllowed("https://weather.mukoko.com", [])).toBe(false);
  });
});

describe("CORS headers (open: any browser origin)", () => {
  it.each([
    "https://weather.mukoko.com",
    "https://kweli.mukoko.com",
    "https://some-new-app.example",
    "http://localhost:5173",
  ])("answers * for %s", async (origin) => {
    const res = await call("/health", makeEnv(bucket()), {
      headers: { Origin: origin },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain("ETag");
  });

  it("is the same answer with no Origin, and never varies on Origin", async () => {
    for (const path of ["/health", "/v1/tiles/0/0/0.mvt"]) {
      const none = await call(path, makeEnv(bucket()));
      expect(none.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(none.headers.get("Vary") ?? "").not.toContain("Origin");
    }
  });

  it("never allows credentials", async () => {
    const res = await call("/v1/tiles/0/0/0.mvt", makeEnv(bucket()), {
      headers: { Origin: "https://weather.mukoko.com" },
    });
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  });

  it("answers preflight 204 for any origin", async () => {
    for (const origin of ["http://localhost:3000", "https://evil.test"]) {
      const res = await call("/v1/tiles/0/0/0.mvt", makeEnv(bucket()), {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "if-none-match",
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Access-Control-Allow-Methods")).toBe(
        "GET, HEAD, OPTIONS",
      );
      expect(res.headers.get("Access-Control-Allow-Headers")).toBe(
        "if-none-match",
      );
      expect(res.headers.get("Access-Control-Max-Age")).toBe("86400");
    }
  });

  it("also covers error responses", async () => {
    const res = await call("/v1/tiles/99/0/0.mvt", makeEnv(bucket()), {
      headers: { Origin: "https://evil.test" },
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("gives the builder's /internal routes no CORS headers", async () => {
    const res = await call("/internal/v1/regions/state", makeEnv(bucket()), {
      headers: { Origin: "https://weather.mukoko.com" },
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("rate limiting", () => {
  const IP = { "CF-Connecting-IP": "203.0.113.7" };
  const refuse = { limit: async () => ({ success: false }) };

  it("answers 429 with Retry-After when the limiter refuses", async () => {
    const env = makeEnv(bucket(), { RATE_LIMITER: refuse });
    const res = await call("/v1/tiles/0/0/0.mvt", env, { headers: IP });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.json()).toEqual({ error: "rate_limited" });
    const style = await call("/v1/styles/light.json", env, { headers: IP });
    expect(style.status).toBe(429);
  });

  it("keys the limit by client IP", async () => {
    const keys: string[] = [];
    const env = makeEnv(bucket(), {
      RATE_LIMITER: {
        limit: async ({ key }) => (keys.push(key), { success: true }),
      },
    });
    await call("/v1/tiles/0/0/0.mvt", env, { headers: IP });
    expect(keys).toEqual(["203.0.113.7"]);
  });

  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002::1", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001:db8:1:2:3::", "2001:db8:1:2::/64"],
    ["2001:db8:1::4:5:6:7", "2001:db8:1:0::/64"],
    ["::1", "0:0:0:0::/64"],
  ])("counts %s as %s", (ip, key) => {
    expect(clientKey(ip)).toBe(key);
  });

  it("gives every address of an IPv6 network one shared limit", async () => {
    const keys = new Set<string>();
    const env = makeEnv(bucket(), {
      RATE_LIMITER: {
        limit: async ({ key }) => (keys.add(key), { success: true }),
      },
    });
    for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2:aaaa::9"])
      await call("/v1/tiles/0/0/0.mvt", env, {
        headers: { "CF-Connecting-IP": ip },
      });
    expect([...keys]).toEqual(["2001:db8:1:2::/64"]);
  });

  it("does not limit a request with no CF-Connecting-IP (no shared bucket)", async () => {
    let calls = 0;
    const env = makeEnv(bucket(), {
      RATE_LIMITER: { limit: async () => (calls++, { success: false }) },
    });
    expect((await call("/v1/tiles/0/0/0.mvt", env)).status).toBe(200);
    expect(calls).toBe(0);
  });

  it("limits tiles only on an edge-cache miss", async () => {
    let calls = 0;
    const env = makeEnv(bucket(), {
      EDGE_CACHE: "on",
      TILES_VERSION: "v-limit-1",
      RATE_LIMITER: { limit: async () => (calls++, { success: true }) },
    });
    const { ctx, settle } = makeCtx();
    const init = { headers: IP };
    const first = await call("/v1/tiles/0/0/0.mvt", env, init, ctx);
    await first.arrayBuffer();
    await settle();
    expect(calls).toBe(1);
    // A cache hit costs the origin nothing, so it does not touch the limiter,
    // even from an IP the limiter would now refuse.
    const refused = makeEnv(bucket(), {
      EDGE_CACHE: "on",
      TILES_VERSION: "v-limit-1",
      RATE_LIMITER: refuse,
    });
    const hit = await call("/v1/tiles/0/0/0.mvt", refused, init, ctx);
    expect(hit.status).toBe(200);
  });

  it("does not limit invalid tile requests (rejected before any work)", async () => {
    let calls = 0;
    const env = makeEnv(bucket(), {
      RATE_LIMITER: { limit: async () => (calls++, { success: true }) },
    });
    expect(
      (await call("/v1/tiles/99/0/0.mvt", env, { headers: IP })).status,
    ).toBe(400);
    expect(calls).toBe(0);
  });

  it("never limits /health", async () => {
    const env = makeEnv(bucket(), { RATE_LIMITER: refuse });
    expect((await call("/health", env, { headers: IP })).status).toBe(200);
  });

  it("fails open when the limiter errors or is absent", async () => {
    const broken = makeEnv(bucket(), {
      RATE_LIMITER: {
        limit: async () => {
          throw new Error("boom");
        },
      },
    });
    expect(
      (await call("/v1/tiles/0/0/0.mvt", broken, { headers: IP })).status,
    ).toBe(200);
    const absent = makeEnv(bucket(), { RATE_LIMITER: undefined });
    expect(
      (await call("/v1/tiles/0/0/0.mvt", absent, { headers: IP })).status,
    ).toBe(200);
  });
});
