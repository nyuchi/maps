import type { Context, Hono } from "hono";
import { jsonError } from "./http";
import type { AppEnv } from "./types";

/**
 * Content-Security-Policy for the dashboard pages.
 *
 * Everything is same-origin: the pages, their scripts, the vendored MapLibre
 * module and its worker, the style, tiles, glyphs and sprites all come from
 * this Worker. `img-src data:` is for MapLibre's own control icons (inlined in
 * its stylesheet); `blob:` covers the fallback worker MapLibre builds when a
 * module worker is unavailable. `frame-src 'self'` is for the Embed builder's
 * live preview, which frames this site's own /embed/ page. No inline script,
 * no inline style, no eval.
 *
 * The one other origin is Cloudflare Web Analytics (page views and load times,
 * no cookies), which Cloudflare adds to the pages itself: its script, by path.
 * It reports to /cdn-cgi/rum on this host, which `connect-src 'self'` covers.
 */
export const ANALYTICS_SCRIPT =
  "https://static.cloudflareinsights.com/beacon.min.js/";

export const CSP = [
  "default-src 'none'",
  `script-src 'self' ${ANALYTICS_SCRIPT}`,
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "frame-src 'self'",
  "manifest-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Content-Security-Policy for /embed/, the page other sites frame. It is the
 * dashboard's policy without frame-src (the page frames nothing) and without
 * the analytics script (it would count other sites' visitors), and any site
 * may frame it: `frame-ancestors *`. The page is a read-only map with no
 * forms, no sign-in and no credentials, so there is nothing to click-jack; the
 * tiles it loads are the same open /v1 routes any site can already fetch
 * (CORS is open), under the same per-IP rate limit. Who may record region
 * demand is a separate, still-gated decision (src/regions/demand.ts).
 */
export const EMBED_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors *",
].join("; ");

/** The HTML names hashed assets, so a short life is enough and safe. */
export const CACHE_HTML = "public, max-age=60, must-revalidate";
/** Content-addressed (hash or version in the path): never changes. */
export const CACHE_IMMUTABLE = "public, max-age=31536000, immutable";
/** favicons, robots.txt, llms.txt: stable names, slow to change. */
export const CACHE_STATIC = "public, max-age=86400";

/** The dashboard pages, each a directory index built by site/. */
export const PAGES = [
  "/",
  "/explorer/",
  "/endpoints/",
  "/embed-builder/",
  "/docs/",
  "/status/",
] as const;

/**
 * Hashed or versioned paths only: everything Astro emits under
 * assets/site/ (every file name carries an 8-character content hash) and
 * anything under assets/vendor/<package>/<version>/. Anything else under
 * /assets is not assumed immutable.
 */
const IMMUTABLE =
  /^\/assets\/(?:site\/[A-Za-z0-9._-]+\.[A-Za-z0-9_-]{8}\.(?:js|css|png)|vendor\/[a-z0-9-]+\/\d+\.\d+\.\d+\/[A-Za-z0-9._-]+)$/;

type Ctx = Context<AppEnv>;

async function fromAssets(
  c: Ctx,
  cacheControl: string,
  extra?: Record<string, string>,
): Promise<Response> {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  if (res.status !== 200 && res.status !== 304) {
    return jsonError(404, "not_found", { "Cache-Control": "no-store" });
  }
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", cacheControl);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  for (const [name, value] of Object.entries(extra ?? {})) {
    headers.set(name, value);
  }
  return new Response(res.body, { status: res.status, headers });
}

/** GET on a dashboard page. */
export function sitePage(c: Ctx): Promise<Response> {
  return fromAssets(c, CACHE_HTML, {
    "Content-Security-Policy": CSP,
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy":
      "geolocation=(self), camera=(), microphone=(), payment=(), usb=()",
    "Cross-Origin-Opener-Policy": "same-origin",
  });
}

/**
 * GET /embed/ : the embeddable map, which any site may frame (EMBED_CSP).
 * CORP is relaxed because a document that is framed across origins has to be
 * loadable across origins.
 */
export function embedPage(c: Ctx): Promise<Response> {
  return fromAssets(c, CACHE_HTML, {
    "Content-Security-Policy": EMBED_CSP,
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy":
      "geolocation=(), camera=(), microphone=(), payment=(), usb=()",
    "Cross-Origin-Resource-Policy": "cross-origin",
  });
}

/** GET /assets/* : hashed bundles and the vendored MapLibre files. */
export function siteAsset(c: Ctx): Promise<Response> {
  return fromAssets(
    c,
    IMMUTABLE.test(c.req.path) ? CACHE_IMMUTABLE : CACHE_STATIC,
  );
}

/** GET /favicon*.png, /robots.txt and /llms.txt. */
export function staticFile(c: Ctx): Promise<Response> {
  return fromAssets(c, CACHE_STATIC);
}

/**
 * The dashboard's routes, in one place: the pages (with a redirect from the
 * form without the trailing slash), the embed page, /assets/*, the favicons,
 * robots.txt and llms.txt. /v1, /health and /openapi.json are not touched here.
 */
export function registerWebRoutes(app: Hono<AppEnv>): void {
  for (const path of PAGES) {
    app.get(path, sitePage);
    if (path !== "/") {
      const bare = path.slice(0, -1);
      app.get(bare, (c) => {
        const url = new URL(c.req.url);
        url.pathname = path;
        return c.redirect(url.toString(), 308);
      });
    }
  }
  app.get("/embed/", embedPage);
  app.get("/embed", (c) => {
    const url = new URL(c.req.url);
    url.pathname = "/embed/";
    return c.redirect(url.toString(), 308);
  });
  app.get("/assets/*", siteAsset);
  app.get("/favicon.png", staticFile);
  app.get("/favicon-dark.png", staticFile);
  app.get("/robots.txt", staticFile);
  app.get("/llms.txt", staticFile);
}
