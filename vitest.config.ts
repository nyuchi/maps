import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Tests run inside workerd via the Workers Vitest pool, against the real
// wrangler.jsonc. R2 and the rate limiter are stubbed in test/helpers.ts:
// no test ever touches a real bucket, the network or Cloudflare.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The STORAGE binding needs a Worker of that name to exist. This one is
      // always down, so the built-in entry falls back to R2; the real storage
      // Worker is tested directly (test/storage.test.ts).
      miniflare: {
        workers: [
          {
            name: "nyuchi-maps-storage",
            modules: true,
            compatibilityDate: "2026-08-01",
            script:
              "export default { fetch: () => new Response(null, { status: 503 }) };",
          },
        ],
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
