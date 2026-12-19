import type { MiddlewareHandler } from "hono";
import { rebuild } from "./http";
import type { AppEnv } from "./types";

/** Split the ALLOWED_ORIGINS var into trimmed, non-empty entries. */
export function parseAllowedOrigins(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

/**
 * Exact match, or "https://*.example.com" to match any one-or-more-label
 * subdomain (never the bare apex, never a different suffix).
 */
export function isOriginAllowed(origin: string, allowed: string[]): boolean {
  for (const entry of allowed) {
    if (entry === origin) return true;
    const star = entry.indexOf("*.");
    if (star > 0 && entry.slice(0, star).endsWith("//")) {
      const scheme = entry.slice(0, star);
      const suffix = entry.slice(star + 1); // ".example.com"
      if (
        origin.startsWith(scheme) &&
        origin.endsWith(suffix) &&
        origin.length > scheme.length + suffix.length &&
        !origin.slice(scheme.length, -suffix.length).includes("/")
      ) {
        return true;
      }
    }
  }
  return false;
}

const ALLOW_METHODS = "GET, HEAD, OPTIONS";
const EXPOSE = "ETag, Content-Length, Content-Encoding";

/**
 * Open CORS. Every public route is read-only, carries no credentials and holds
 * nothing secret, so any browser origin may read it: the answer is
 * `Access-Control-Allow-Origin: *`, the same for every caller. There is no
 * per-app list to grow, and with no Origin dependence the response needs no
 * `Vary: Origin`, so one cached copy serves every site.
 *
 * ALLOWED_ORIGINS is not this: it still decides who may frame /embed
 * (frame-ancestors) and who may record region demand. The builder's /internal
 * routes are server to server and get no CORS headers at all.
 */
export const cors: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.path.startsWith("/internal/")) return next();

  if (c.req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": ALLOW_METHODS,
        "Access-Control-Allow-Headers":
          c.req.header("Access-Control-Request-Headers") ?? "",
        "Access-Control-Max-Age": "86400",
        // The allowed headers echo the request's, so the preflight varies on them.
        Vary: "Access-Control-Request-Headers",
      },
    });
  }

  await next();

  // Rebuild the response: ones from the Cache API have immutable headers.
  // rebuild() keeps encodeBody "manual" for already-compressed tiles.
  const res = rebuild(c.res);
  res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("Access-Control-Expose-Headers", EXPOSE);
  c.res = res;
};
