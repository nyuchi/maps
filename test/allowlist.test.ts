import { afterEach, describe, expect, it } from "vitest";
import {
  ALLOWLIST_KEY,
  allowedOrigins,
  forgetAllowlist,
  parseAllowlist,
} from "../src/allowlist";
import { mayCreateDemand } from "../src/regions/demand";
import type { Env } from "../src/types";

const DOC = JSON.stringify({
  version: 1,
  origins: [
    { origin: "https://kweli.mukoko.com", type: "internal", note: "Kweli" },
    { origin: "https://www.iconic-expeditions.com/", type: "partner" },
    { origin: "https://x.test;script-src *", type: "project" },
    { origin: "https://y.test", type: "friend" },
    { type: "project" },
  ],
});

function kv(value: string | null | Error) {
  let reads = 0;
  return {
    get reads() {
      return reads;
    },
    binding: {
      get: async (key: string) => {
        reads++;
        expect(key).toBe(ALLOWLIST_KEY);
        if (value instanceof Error) throw value;
        return value;
      },
    } as unknown as KVNamespace,
  };
}

const env = (overrides: Partial<Env>): Env =>
  ({ ALLOWED_ORIGINS: "https://fallback.test", ...overrides }) as Env;

afterEach(() => forgetAllowlist());

describe("parseAllowlist", () => {
  it("keeps entries with a valid origin and a known type", () => {
    expect(parseAllowlist(DOC)).toEqual([
      { origin: "https://kweli.mukoko.com", type: "internal", note: "Kweli" },
      { origin: "https://www.iconic-expeditions.com", type: "partner" },
    ]);
  });

  it("gives null when nothing is usable", () => {
    for (const text of [
      null,
      "",
      "not json",
      '{"origins":{}}',
      '{"origins":[]}',
    ]) {
      expect(parseAllowlist(text), String(text)).toBeNull();
    }
  });
});

describe("allowedOrigins", () => {
  it("reads the KV list and holds it in the isolate", async () => {
    const store = kv(DOC);
    const e = env({ ALLOWLIST: store.binding });
    const want = [
      "https://kweli.mukoko.com",
      "https://www.iconic-expeditions.com",
    ];
    expect(await allowedOrigins(e)).toEqual(want);
    expect(await allowedOrigins(e)).toEqual(want);
    expect(store.reads).toBe(1);
  });

  it("falls back to ALLOWED_ORIGINS without the binding, on an empty key or a KV error", async () => {
    expect(await allowedOrigins(env({}))).toEqual(["https://fallback.test"]);
    expect(await allowedOrigins(env({ ALLOWLIST: kv(null).binding }))).toEqual([
      "https://fallback.test",
    ]);
    expect(
      await allowedOrigins(env({ ALLOWLIST: kv(new Error("down")).binding })),
    ).toEqual(["https://fallback.test"]);
  });

  it("does not cache the fallback, so a list added to KV is used at once", async () => {
    expect(await allowedOrigins(env({ ALLOWLIST: kv(null).binding }))).toEqual([
      "https://fallback.test",
    ]);
    expect(await allowedOrigins(env({ ALLOWLIST: kv(DOC).binding }))).toContain(
      "https://kweli.mukoko.com",
    );
  });
});

describe("mayCreateDemand with the KV list", () => {
  const headers = (h: Record<string, string>) => new Headers(h);

  it("lets a listed partner record demand and refuses an unlisted site", async () => {
    const e = env({ ALLOWLIST: kv(DOC).binding });
    expect(
      await mayCreateDemand(
        e,
        headers({ Origin: "https://www.iconic-expeditions.com" }),
      ),
    ).toBe(true);
    expect(
      await mayCreateDemand(e, headers({ Origin: "https://fallback.test" })),
    ).toBe(false);
    expect(
      await mayCreateDemand(e, headers({ Origin: "https://evil.example" })),
    ).toBe(false);
  });

  it("still allows a same-origin fetch from the map page without reading KV", async () => {
    const store = kv(DOC);
    expect(
      await mayCreateDemand(
        env({ ALLOWLIST: store.binding }),
        headers({ "Sec-Fetch-Site": "same-origin" }),
      ),
    ).toBe(true);
    expect(store.reads).toBe(0);
  });
});
