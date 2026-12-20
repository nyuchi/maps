import { parseAllowedOrigins } from "./cors";
import type { Env } from "./types";

/**
 * The list of Nyuchi's own sites, its partners' and its projects' that may
 * record region demand (ask for a new area to be built). It lives in the KV
 * namespace bound as ALLOWLIST, under the key "origins", so a site can be added
 * or removed without a deploy (docs/allowlist.md). The ALLOWED_ORIGINS var is
 * the fallback when the binding is missing, the key is empty or unreadable, or
 * KV fails.
 *
 * The key holds one JSON document:
 *
 *   { "version": 1, "updated": "2026-12-20",
 *     "origins": [{ "origin": "https://kweli.mukoko.com",
 *                   "type": "internal", "note": "Mukoko Kweli" }] }
 *
 * "type" is "internal" (Nyuchi's own), "partner" or "project". Only "origin"
 * is used to decide today; "type" and "note" keep the list readable and let
 * partners be treated differently later. Other keys in the namespace are left
 * for later uses, such as developer keys.
 */
export const ALLOWLIST_KEY = "origins";
export const ORIGIN_TYPES = ["internal", "partner", "project"] as const;
export type OriginType = (typeof ORIGIN_TYPES)[number];

export interface AllowedOrigin {
  origin: string;
  type: OriginType;
  note?: string;
}

/** How long one isolate keeps the list before reading KV again. */
export const ALLOWLIST_TTL_MS = 5 * 60_000;

const ORIGIN = /^https?:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$/;

/**
 * Parse the KV document. Entries with a malformed origin or an unknown type
 * are dropped; a document that is not the expected shape, or has no valid
 * entry, gives null so the caller falls back.
 */
export function parseAllowlist(text: string | null): AllowedOrigin[] | null {
  if (!text) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const list = (doc as { origins?: unknown } | null)?.origins;
  if (!Array.isArray(list)) return null;
  const out: AllowedOrigin[] = [];
  for (const item of list) {
    const e = item as Partial<AllowedOrigin> | null;
    const origin =
      typeof e?.origin === "string" ? e.origin.trim().replace(/\/+$/, "") : "";
    if (!ORIGIN.test(origin)) continue;
    if (!ORIGIN_TYPES.includes(e?.type as OriginType)) continue;
    out.push({
      origin,
      type: e!.type as OriginType,
      ...(typeof e?.note === "string" ? { note: e.note } : {}),
    });
  }
  return out.length ? out : null;
}

let cached: { origins: string[]; until: number } | null = null;

/** Forget the cached list (tests). */
export function forgetAllowlist(): void {
  cached = null;
}

/**
 * The origins that may record region demand: the KV list, cached in this
 * isolate for ALLOWLIST_TTL_MS, or ALLOWED_ORIGINS when KV has nothing usable
 * (the fallback is not cached, so the list is used as soon as it appears).
 * Demand is checked only for tiles outside the stored coverage, so a KV read
 * here is rare, and KV's own edge cache (cacheTtl) keeps it fast. Never throws.
 */
export async function allowedOrigins(env: Env): Promise<string[]> {
  const now = Date.now();
  if (cached && cached.until > now) return cached.origins;
  if (env.ALLOWLIST) {
    try {
      const list = parseAllowlist(
        await env.ALLOWLIST.get(ALLOWLIST_KEY, { cacheTtl: 300 }),
      );
      if (list) {
        const origins = list.map((e) => e.origin);
        cached = { origins, until: now + ALLOWLIST_TTL_MS };
        return origins;
      }
    } catch {
      // KV is down or the binding is wrong: use the configured list.
    }
  }
  return parseAllowedOrigins(env.ALLOWED_ORIGINS);
}
