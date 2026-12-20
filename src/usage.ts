import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./types";

/**
 * Usage counting: one Workers Analytics Engine data point per request, saying
 * WHICH APP called and which part of the API it used, so daily requests per
 * app can be read back (docs/usage.md, scripts/usage-report.mjs).
 *
 * Nothing personal is written: no IP address, no full URL, no path or query,
 * no User-Agent string, no cookie. A caller is named by a site's host name
 * (from Origin, else Referer), by the X-Nyuchi-App header a server sends, or
 * by a fixed label. The region builder is labelled "region-builder" (kind
 * "builder") so it can be left out of growth numbers and still be seen.
 *
 * It never changes a response and fails open: with no USAGE binding, or when
 * the write throws, the request is served exactly as before.
 */

/** How the caller was recognised. Stored as blob2. */
export type CallerKind =
  | "builder" // the region builder's /internal routes
  | "header" // a server that named itself with X-Nyuchi-App
  | "servers-api" // carries the Servers API's X-Nyuchi-Origin credential
  | "site" // a web page: the host of its Origin or Referer
  | "crawler" // a search or link-preview robot
  | "service-binding" // another Worker in the account, through a binding
  | "direct"; // anything else (scripts, curl, an app with no Origin)

export interface Caller {
  app: string;
  kind: CallerKind;
}

/** Header a server-side caller may send to name itself. */
export const APP_HEADER = "X-Nyuchi-App";

const APP_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MAX_HOST_LENGTH = 80;
const CRAWLER = /bot\b|bot\/|crawl|spider|slurp|facebookexternalhit/i;

/**
 * The host of a URL-like header value, as an app name, or null. Local and
 * raw-address hosts collapse to "local": they name a machine, not an app.
 */
export function hostOf(value: string | undefined | null): string | null {
  if (!value || value === "null") return null;
  let host: string;
  try {
    host = new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host) return null;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.startsWith("[") || // IPv6 literal
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) // IPv4 literal
  ) {
    return "local";
  }
  if (host.startsWith("www.")) host = host.slice(4);
  return host.length <= MAX_HOST_LENGTH ? host : host.slice(0, MAX_HOST_LENGTH);
}

/** Who is calling, from headers and the path only. Pure, for tests. */
export function identifyCaller(path: string, headers: Headers): Caller {
  if (path.startsWith("/internal/")) {
    return { app: "region-builder", kind: "builder" };
  }

  const named = headers.get(APP_HEADER)?.trim().toLowerCase();
  if (named && APP_NAME.test(named)) return { app: named, kind: "header" };

  if (headers.has("X-Nyuchi-Origin")) {
    return { app: "servers-api", kind: "servers-api" };
  }

  const site = hostOf(headers.get("Origin")) ?? hostOf(headers.get("Referer"));
  if (site) return { app: site, kind: "site" };

  if (CRAWLER.test(headers.get("User-Agent") ?? "")) {
    return { app: "crawler", kind: "crawler" };
  }

  // Every request that reaches the Worker from the internet carries
  // CF-Connecting-IP; a call through a service binding does not, unless the
  // calling Worker forwards it. Read here, never stored.
  if (!headers.has("CF-Connecting-IP")) {
    return { app: "service-binding", kind: "service-binding" };
  }

  return { app: "direct", kind: "direct" };
}

/** A small, fixed set of route names. Stored as blob3. */
export function routeGroup(path: string): string {
  if (path.startsWith("/internal/")) return "internal";
  const v1 =
    /^\/v1\/(?:sources\/[^/]+\/)?(tiles\.json|tiles|styles|fonts|sprites)(?:\/|$)/.exec(
      path,
    );
  if (v1) return v1[1] === "tiles.json" ? "tilejson" : v1[1]!;
  if (path.startsWith("/v1/")) return "v1-other";
  if (path === "/health" || path === "/ready") return "health";
  if (path === "/openapi.json") return "openapi";
  if (path === "/embed" || path.startsWith("/embed/")) return "embed";
  return "page";
}

/** "2xx", "3xx", "4xx" or "5xx". Stored as blob4. */
export function statusClass(status: number): string {
  return `${Math.min(5, Math.max(1, Math.floor(status / 100)))}xx`;
}

/**
 * Mounted first, on every route, so it sees the final status (after the
 * error handler, CORS and origin auth). OPTIONS preflights are not counted:
 * they are browser plumbing, not use.
 */
export const usage: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const dataset = c.env.USAGE;
  if (!dataset || c.req.method === "OPTIONS") return;
  try {
    const caller = identifyCaller(c.req.path, c.req.raw.headers);
    dataset.writeDataPoint({
      indexes: [caller.app],
      blobs: [
        caller.app,
        caller.kind,
        routeGroup(c.req.path),
        statusClass(c.res.status),
      ],
      doubles: [1],
    });
  } catch (err) {
    console.error("usage count failed, request unaffected", err);
  }
};
