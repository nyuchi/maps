import { beforeEach, describe, expect, it } from "vitest";
import {
  CircuitBreaker,
  DEFAULT_RETRY_AFTER_SECONDS,
  breakerOptions,
  resetBreakers,
} from "../src/breaker";
import { forgetRecentDemand, reportDemand } from "../src/regions/demand";
import type { Env } from "../src/types";
import { StubBucket, buildPmtiles, call, makeCtx, makeEnv } from "./helpers";

const MVT = new TextEncoder().encode("fake-mvt-tile-bytes");
const IP = { "CF-Connecting-IP": "203.0.113.9" };

/** A bucket that can be switched to failing or never answering. */
class FlakyBucket extends StubBucket {
  mode: "ok" | "fail" | "hang" = "ok";

  override async get(
    key: string,
    options?: Parameters<StubBucket["get"]>[1],
  ): Promise<unknown> {
    if (this.mode === "fail") {
      this.gets.push({ key, range: options?.range });
      throw new Error("R2 down");
    }
    if (this.mode === "hang") {
      this.gets.push({ key, range: options?.range });
      return new Promise(() => {});
    }
    return super.get(key, options);
  }
}

function flaky(): FlakyBucket {
  const b = new FlakyBucket();
  b.put(
    "tiles/test.pmtiles",
    buildPmtiles(
      [
        { z: 0, x: 0, y: 0, data: MVT },
        { z: 2, x: 1, y: 1, data: MVT },
      ],
      { maxZoom: 3 },
    ),
  );
  b.put("fonts/Noto Sans Regular/512-767.pbf", new Uint8Array([7]), "f1");
  b.put("sprites/light.json", '{"icon":{}}', "s1");
  return b;
}

beforeEach(() => {
  resetBreakers();
});

describe("CircuitBreaker", () => {
  const opts = { failures: 3, windowMs: 10_000, openMs: 5_000 };

  it("opens after enough failures inside the window", () => {
    const b = new CircuitBreaker("t", opts);
    b.failure(1000);
    b.failure(2000);
    expect(b.allow(2500)).toBe(true);
    b.failure(3000);
    expect(b.state(3000)).toBe("open");
    expect(b.allow(3001)).toBe(false);
    expect(b.retryAfterSeconds(3001)).toBe(5);
  });

  it("does not open when the failures are spread out", () => {
    const b = new CircuitBreaker("t", opts);
    b.failure(0);
    b.failure(6000);
    b.failure(12_000); // the first one fell out of the window
    expect(b.state(12_000)).toBe("closed");
  });

  it("a success clears the count", () => {
    const b = new CircuitBreaker("t", opts);
    b.failure(0);
    b.failure(1);
    b.success();
    b.failure(2);
    expect(b.state(2)).toBe("closed");
  });

  it("lets one trial through when half-open; success closes it", () => {
    const b = new CircuitBreaker("t", opts);
    for (const t of [0, 1, 2]) b.failure(t);
    expect(b.state(6000)).toBe("half-open");
    expect(b.allow(6000)).toBe(true);
    expect(b.allow(6001)).toBe(false); // the trial is still running
    b.success();
    expect(b.state(6002)).toBe("closed");
    expect(b.allow(6002)).toBe(true);
  });

  it("does not wait for ever for a trial whose request went away", () => {
    const b = new CircuitBreaker("t", opts);
    for (const t of [0, 1, 2]) b.failure(t);
    expect(b.allow(6000)).toBe(true);
    expect(b.allow(10_999)).toBe(false);
    expect(b.allow(11_000)).toBe(true);
  });

  it("a failed trial opens it again", () => {
    const b = new CircuitBreaker("t", opts);
    for (const t of [0, 1, 2]) b.failure(t);
    expect(b.allow(6000)).toBe(true);
    b.failure(6000);
    expect(b.state(6001)).toBe("open");
    expect(b.allow(10_999)).toBe(false);
    expect(b.allow(11_000)).toBe(true);
  });

  it("suggests the default retry while closed", () => {
    expect(new CircuitBreaker("t", opts).retryAfterSeconds()).toBe(
      DEFAULT_RETRY_AFTER_SECONDS,
    );
  });

  it("reads its settings from the environment, with safe defaults", () => {
    const env = { BREAKER_FAILURES: "2", BREAKER_OPEN_SECONDS: "x" } as Env;
    expect(breakerOptions(env)).toEqual({
      failures: 2,
      windowMs: 30_000,
      openMs: 15_000,
    });
    expect(breakerOptions({ BREAKER_FAILURES: "0" } as Env).failures).toBe(5);
  });
});

describe("R2 failures", () => {
  it("answer 503 with Retry-After instead of 500", async () => {
    const bucket = flaky();
    const env = makeEnv(bucket);
    // The header and root directory are read and cached while R2 is up.
    expect((await call("/v1/tiles/0/0/0.mvt", env)).status).toBe(200);
    bucket.mode = "fail";
    const res = await call("/v1/tiles/2/1/1.mvt", env);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "archive_unavailable" });
    expect(res.headers.get("Retry-After")).toBe(
      String(DEFAULT_RETRY_AFTER_SECONDS),
    );
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("time out instead of hanging", async () => {
    const bucket = flaky();
    const env = makeEnv(bucket, { R2_TIMEOUT_MS: "100" });
    bucket.mode = "hang";
    const started = Date.now();
    const res = await call("/v1/tiles/0/0/0.mvt", env);
    expect(res.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("open the breaker: no more R2 calls, cached tiles still served", async () => {
    const bucket = flaky();
    const env = makeEnv(bucket, {
      EDGE_CACHE: "on",
      TILES_VERSION: "v-breaker-1",
      BREAKER_FAILURES: "2",
    });
    const { ctx, settle } = makeCtx();
    const cached = await call("/v1/tiles/0/0/0.mvt", env, undefined, ctx);
    expect(cached.status).toBe(200);
    await cached.arrayBuffer();
    await settle();

    bucket.mode = "fail";
    expect((await call("/v1/tiles/2/1/1.mvt", env)).status).toBe(503);
    expect((await call("/v1/tiles/2/1/1.mvt", env)).status).toBe(503);

    const reads = bucket.gets.length;
    const fast = await call("/v1/tiles/2/1/1.mvt", env);
    expect(fast.status).toBe(503);
    expect(Number(fast.headers.get("Retry-After"))).toBeGreaterThan(1);
    expect(bucket.gets.length).toBe(reads); // R2 was not called

    const fromCache = await call("/v1/tiles/0/0/0.mvt", env, undefined, ctx);
    expect(fromCache.status).toBe(200);
    expect(bucket.gets.length).toBe(reads);
  });

  it("answer 503 for glyphs too", async () => {
    const bucket = flaky();
    bucket.mode = "fail";
    const res = await call(
      "/v1/fonts/Noto%20Sans%20Regular/512-767.pbf",
      makeEnv(bucket),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).not.toBeNull();
  });

  it("keep the absent-archive answer as it was", async () => {
    const res = await call("/v1/tiles/0/0/0.mvt", makeEnv(new StubBucket()));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBeNull();
  });
});

describe("glyphs and sprites at the edge", () => {
  it("are served from the edge cache: no R2 read, no rate limit", async () => {
    const bucket = flaky();
    let limits = 0;
    const env = makeEnv(bucket, {
      EDGE_CACHE: "on",
      RATE_LIMITER: { limit: async () => (limits++, { success: true }) },
    });
    const { ctx, settle } = makeCtx();
    const path = "/v1/fonts/Noto%20Sans%20Regular/512-767.pbf";
    const first = await call(path, env, { headers: IP }, ctx);
    expect(first.status).toBe(200);
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(
      new Uint8Array([7]),
    );
    await settle();
    expect(limits).toBe(1);
    const reads = bucket.gets.length;

    const refused = makeEnv(bucket, {
      EDGE_CACHE: "on",
      RATE_LIMITER: { limit: async () => ({ success: false }) },
    });
    const second = await call(`${path}?x=1`, refused, { headers: IP }, ctx);
    expect(second.status).toBe(200);
    expect(second.headers.get("ETag")).toBe('"f1"');
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(
      new Uint8Array([7]),
    );
    expect(bucket.gets.length).toBe(reads);

    // A conditional request answered from the edge is a 304.
    const revalidated = await call(
      path,
      refused,
      { headers: { ...IP, "If-None-Match": '"f1"' } },
      ctx,
    );
    expect(revalidated.status).toBe(304);
  });

  it("are rate limited on a miss", async () => {
    const env = makeEnv(flaky(), {
      RATE_LIMITER: { limit: async () => ({ success: false }) },
    });
    const res = await call("/v1/sprites/light.json", env, { headers: IP });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
  });
});

describe("the demand ledger breaker", () => {
  it("stops calling a failing ledger", async () => {
    forgetRecentDemand();
    let calls = 0;
    const stub = {
      record: async () => {
        calls++;
        throw new Error("ledger down");
      },
    };
    const env = {
      ...makeEnv(new StubBucket()),
      BREAKER_FAILURES: "2",
      DEMAND: {
        idFromName: () => ({}),
        get: () => stub,
      } as unknown as Env["DEMAND"],
    } as Env;
    for (let i = 0; i < 4; i++) {
      expect(
        await reportDemand(env, {
          cell: "6-36-35",
          tile: `10/${580 + i}/570`,
          ip: "203.0.113.9",
        }),
      ).toBe("skipped");
    }
    expect(calls).toBe(2);
  });
});
