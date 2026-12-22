import type { Context, Hono } from "hono";
import { jsonError, responseInit } from "./http";
import { parseLang } from "./validate";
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

/** The worker script MapLibre starts, at the exact address it asks for. */
export const MAPLIBRE_WORKER =
  "/assets/vendor/maplibre-gl/6.19.0/maplibre-gl-worker.mjs?v=6.19.0";

/**
 * The label fonts an embed will need at once: all three from town level down,
 * one when it opens on whole countries. Same defaults as embed.js.
 */
export function embedFonts(
  center: string | null,
  zoomText: string | null,
): string[] {
  const zoom = zoomText?.trim() ? Number(zoomText) : center ? 11 : 0;
  return zoom >= 6 ? ["Regular", "Medium", "Italic"] : ["Italic"];
}

/**
 * `Link` header of the two pages that open straight on a map: what MapLibre
 * will ask for once it runs. Its own script takes seconds on a phone, and
 * without this the style, the TileJSON, the icons and the worker each wait for
 * it in turn. In a header and not in the HTML because the address decides the
 * style. `media` picks light or dark as the page does when nothing else says,
 * and the sharp icons only for the screens that use them.
 */
export function mapPreloads(
  style: string | null,
  lang: string | null,
  fonts: string[] = [],
): string {
  const only = style === "light" || style === "dark" ? style : null;
  const validLang = lang ? parseLang(lang) : null;
  const query = validLang ? `?lang=${validLang}` : "";
  const preload = (href: string, media: string[] = [], low = false) =>
    [
      `<${href}>`,
      "rel=preload",
      "as=fetch",
      "crossorigin",
      ...(media.length ? [`media="${media.join(" and ")}"`] : []),
      ...(low ? ["fetchpriority=low"] : []),
    ].join("; ");
  const sharp = "(min-resolution: 1.01dppx)";
  return [
    preload("/v1/tiles.json"),
    ...(only ? [only] : ["light", "dark"]).flatMap((name) => {
      const media = only ? [] : [`(prefers-color-scheme: ${name})`];
      return [
        preload(`/v1/styles/${name}.json${query}`, media),
        preload(`/v1/sprites/${name}@2x.json`, [...media, sharp], true),
        preload(`/v1/sprites/${name}@2x.png`, [...media, sharp], true),
      ];
    }),
    preload(MAPLIBRE_WORKER, [], true),
    ...fonts.map((f) =>
      preload(`/v1/fonts/Noto%20Sans%20${f}/0-255.pbf`, [], true),
    ),
  ].join(", ");
}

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
    ...(c.req.path === "/explorer/"
      ? { Link: mapPreloads(null, c.req.query("lang") ?? null) }
      : {}),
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
    Link: mapPreloads(
      c.req.query("style") ?? null,
      c.req.query("lang") ?? null,
      embedFonts(c.req.query("center") ?? null, c.req.query("zoom") ?? null),
    ),
    "Content-Security-Policy": EMBED_CSP,
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy":
      "geolocation=(), camera=(), microphone=(), payment=(), usb=()",
    "Cross-Origin-Resource-Policy": "cross-origin",
  });
}

/** The files scripts/build-web.mjs also writes as `<name>.br`, and their type. */
const COMPRESSED = /^\/assets\/(?:vendor\/.+\.(?:mjs|css)|site\/.+\.css)$/;
const compressedType = (path: string): string =>
  path.endsWith(".css")
    ? "text/css; charset=utf-8"
    : "text/javascript; charset=utf-8";

/**
 * Whether the client itself takes Brotli. Cloudflare rewrites Accept-Encoding
 * before the Worker sees it and keeps the original in `cf`.
 */
function takesBrotli(request: Request): boolean {
  const cf = request.cf as { clientAcceptEncoding?: string } | undefined;
  const accepts =
    cf?.clientAcceptEncoding ?? request.headers.get("Accept-Encoding") ?? "";
  return accepts
    .split(",")
    .some((e) => /^br(?:;q=(?!0(?:\.0*)?$).*)?$/.test(e.replace(/\s/g, "")));
}

/**
 * GET /assets/* : hashed bundles and the vendored MapLibre files.
 *
 * MapLibre is most of what a first visit downloads. Compressed once, at build
 * time and as hard as Brotli can, it is a fifth smaller than what Cloudflare
 * makes on the fly, so a client that takes Brotli gets that copy.
 */
export async function siteAsset(c: Ctx): Promise<Response> {
  const { path } = c.req;
  const cacheControl = IMMUTABLE.test(path) ? CACHE_IMMUTABLE : CACHE_STATIC;
  if (!COMPRESSED.test(path)) return fromAssets(c, cacheControl);
  if (takesBrotli(c.req.raw) && !c.req.header("Range")) {
    const url = new URL(c.req.url);
    url.pathname += ".br";
    url.search = "";
    const validator = c.req.header("If-None-Match");
    const res = await c.env.ASSETS.fetch(
      new Request(url, {
        headers: validator ? { "If-None-Match": validator } : {},
      }),
    );
    if (res.status === 200 || res.status === 304) {
      const etag = res.headers.get("ETag");
      const headers = new Headers({
        "Content-Type": compressedType(path),
        "Content-Encoding": "br",
        "Cache-Control": cacheControl,
        Vary: "Accept-Encoding",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        ...(etag ? { ETag: etag } : {}),
      });
      return new Response(res.body, responseInit(res.status, headers));
    }
  }
  return fromAssets(c, cacheControl, { Vary: "Accept-Encoding" });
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
