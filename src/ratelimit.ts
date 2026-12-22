import type { Context, MiddlewareHandler } from "hono";
import { clientKey } from "./clientkey";
import { jsonError } from "./http";
import type { AppEnv } from "./types";

/**
 * Per-client limit (address, or /64 for IPv6: src/clientkey.ts) through the Workers rate limiting binding (RATE_LIMITER).
 *
 * - It fails open: a missing binding or a limiter error must never take the
 *   map down.
 * - A request with no CF-Connecting-IP (never the case behind Cloudflare;
 *   local dev and tests only) has nothing to key on, so it is not limited
 *   rather than sharing one global "unknown" bucket that could throttle
 *   everyone at once.
 * - A request carrying a verified X-Nyuchi-Origin signature (originauth in
 *   "log" or "enforce" mode) is not limited. Server-side callers such as
 *   Workers and hosted apps share egress addresses, so several of our own
 *   apps could otherwise spend one address's limit together. The signature
 *   needs a key from ORIGIN_AUTH_KEYS, expires in a minute and cannot be
 *   replayed, and the request is still counted by usage. With ORIGIN_AUTH
 *   "off" nothing is verified and everyone is limited by address.
 * - Tile, glyph and sprite requests are limited only when they miss the
 *   edge cache (see limitedOnMiss below): cache hits cost the origin nothing, and
 *   many users behind one carrier-grade NAT address must not exhaust the
 *   limit just by loading cached tiles.
 */
export async function checkRateLimit(
  c: Context<AppEnv>,
): Promise<Response | null> {
  const limiter = c.env.RATE_LIMITER;
  const ip = c.req.header("CF-Connecting-IP");
  if (!limiter || !ip) return null;
  if (c.get("originVerified")) return null;
  try {
    const { success } = await limiter.limit({ key: clientKey(ip) });
    if (!success)
      return jsonError(429, "rate_limited", { "Retry-After": "60" });
  } catch (err) {
    console.error("rate limiter failed, allowing request", err);
  }
  return null;
}

/**
 * Tiles, glyphs and sprites do their own check, after the edge cache lookup:
 * only a miss reaches R2. One map load asks for several glyph ranges and a
 * sprite; counting cache hits would spend a visitor's limit on free answers.
 */
const LIMITED_ON_MISS =
  /^\/v1\/((sources\/[^/]+\/)?tiles\/[^/]+\/[^/]+\/[^/]+|fonts\/[^/]+\/[^/]+|sprites\/[^/]+)$/;

export const limitedOnMiss = (path: string): boolean =>
  LIMITED_ON_MISS.test(path);

/** Limit every /v1 route except those that limit themselves on a miss. */
export const rateLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!limitedOnMiss(c.req.path)) {
    const limited = await checkRateLimit(c);
    if (limited) return limited;
  }
  await next();
};
