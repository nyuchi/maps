import { EtagMismatch, bytesToHeader } from "pmtiles";
import {
  ArchiveMissingError,
  DEFAULT_TILES_KEY,
  forgetArchive,
  openArchive,
  openArchiveUncached,
  readRange,
} from "../archive";
import { guardedR2 } from "../breaker";
import { currentArchiveNow, parsePointer, pointerKey } from "../current";
import { logEvent, manifestKey } from "../regions/config";
import type { Env } from "../types";
import { preloadTiles } from "./preload";
import {
  EMPTY_TILE,
  HEADER_BYTES,
  OBJECT_ETAG,
  PRELOAD_PATH,
  STORAGE_ORIGIN,
  objectPath,
  packStart,
  rangePath,
  tilePath,
} from "./protocol";

/**
 * The storage Worker: the only thing it does is read the bucket.
 *
 * It has no public address. The public Worker calls it through a service
 * binding, and two settings in wrangler.storage.jsonc do the work:
 *
 * - `cache`: Cloudflare keeps its answers in front of it, in the caller's data
 *   centre and in an upper tier that all data centres share. One visitor's
 *   miss therefore helps visitors everywhere, and a hit never runs this code.
 * - `placement`: on a miss it runs beside the bucket, so the header, directory
 *   and tile reads are local and the caller pays for one trip, not one each.
 *
 * It counts no usage and applies no rate limit. Both stay in the public Worker,
 * which sees every request (docs/ARCHITECTURE.md, "Storage").
 */

/** Keyed by the archive's ETag, so never wrong: keep as long as allowed. */
const KEEP = "public, max-age=2592000, no-transform";
/** The header read has no ETag in its key, so it is checked again soon. */
const KEEP_HEADER =
  "public, max-age=300, stale-while-revalidate=86400, no-transform";
/**
 * The regions manifest and the live-archive pointer change in place. The
 * refresh waits three minutes after a switch (src/refresh/workflow.ts), so
 * these must stay well under that.
 */
const KEEP_JSON = "public, max-age=20, stale-while-revalidate=20, no-transform";
/** Glyphs and sprites change with a release at most. */
const KEEP_ASSET = "public, max-age=86400, no-transform";
const KEEP_ABSENT = "public, max-age=30";
const NO_STORE = "no-store";

const MAX_RANGE_BYTES = 16 * 1024 * 1024;
/** A manifest or metadata block larger than this is asked for on its own. */
const MAX_START_PART_BYTES = 128 * 1024;
const PRELOAD_AT_ONCE = 6;

const ARCHIVE_KEY = /^tiles\/[A-Za-z0-9._/-]+\.pmtiles$/;
const JSON_KEY = /^tiles\/[A-Za-z0-9._-]+\.json$/;
const OBJECT_KEY =
  /^(?:tiles\/[A-Za-z0-9._-]+\.json|fonts\/[^/]+\/\d+-\d+\.pbf|sprites\/[A-Za-z0-9._@-]+\.(?:json|png))$/;

/** Cache tag of everything cut from one archive (purge by tag). */
export const archiveTag = (etag: string): string => `archive-${etag}`;

const fail = (status: number, error: string): Response =>
  Response.json({ error }, { status, headers: { "Cache-Control": NO_STORE } });

function bytes(
  body: ArrayBuffer | null,
  cacheControl: string,
  tag: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(body, {
    headers: {
      // Always opaque bytes: a tile's own gzip encoding is the public Worker's
      // to declare, so nothing on the way may unpack or repack it.
      "Content-Type": "application/octet-stream",
      "Cache-Control": cacheControl,
      "Cache-Tag": tag,
      ...extra,
    },
  });
}

const whole = (value: string | null): number | null =>
  value !== null && /^\d{1,15}$/.test(value) ? Number(value) : null;

async function tile(env: Env, url: URL): Promise<Response> {
  const m = /^\/tile\/(\d{1,2})\/(\d{1,8})\/(\d{1,8})$/.exec(url.pathname);
  const key = url.searchParams.get("key") ?? "";
  const etag = url.searchParams.get("etag");
  if (!m || !etag || !ARCHIVE_KEY.test(key)) return fail(400, "bad_request");
  const archive = openArchive(env, key);
  // This isolate may still hold the header of the archive before this one.
  if ((await archive.getHeader()).etag !== etag) await forgetArchive(env, key);
  const found = await archive.getZxy(Number(m[1]), Number(m[2]), Number(m[3]));
  // Checked after the read: the library re-reads the header by itself when the
  // archive changed underneath it, and that tile must not be kept under the
  // old archive's name.
  if ((await archive.getHeader()).etag !== etag) return fail(409, "replaced");
  const tag = archiveTag(etag);
  return found
    ? bytes(found.data, KEEP, tag, { [OBJECT_ETAG]: etag })
    : bytes(null, KEEP, tag, { [OBJECT_ETAG]: etag, [EMPTY_TILE]: "1" });
}

async function range(env: Env, url: URL): Promise<Response> {
  const key = url.searchParams.get("key") ?? "";
  const offset = whole(url.searchParams.get("offset"));
  const length = whole(url.searchParams.get("length"));
  const etag = url.searchParams.get("etag") ?? undefined;
  if (
    !ARCHIVE_KEY.test(key) ||
    offset === null ||
    !length ||
    length > MAX_RANGE_BYTES
  ) {
    return fail(400, "bad_request");
  }
  const got = await readRange(env, key, offset, length, etag);
  return bytes(
    got.data,
    etag ? KEEP : KEEP_HEADER,
    archiveTag(got.etag ?? etag ?? "unknown"),
    got.etag ? { [OBJECT_ETAG]: got.etag } : {},
  );
}

async function object(env: Env, url: URL): Promise<Response> {
  const key = url.searchParams.get("key") ?? "";
  if (!OBJECT_KEY.test(key)) return fail(400, "bad_request");
  const got = await guardedR2(env, async () => {
    const o = await env.MAPS_BUCKET.get(key);
    return o ? { data: await o.arrayBuffer(), etag: o.etag } : null;
  });
  if (!got) {
    return Response.json(
      { error: "not_found" },
      { status: 404, headers: { "Cache-Control": KEEP_ABSENT } },
    );
  }
  return bytes(
    got.data,
    key.startsWith("tiles/") ? KEEP_JSON : KEEP_ASSET,
    key.split("/")[0]!,
    { [OBJECT_ETAG]: got.etag },
  );
}

/** protocol.ts, `Start`: the reads a data centre makes before its first tile. */
async function start(env: Env, url: URL): Promise<Response> {
  const fallback = url.searchParams.get("key") ?? "";
  const pointerAt = url.searchParams.get("pointer") ?? "";
  const manifestAt = url.searchParams.get("manifest") ?? "";
  if (
    !ARCHIVE_KEY.test(fallback) ||
    !JSON_KEY.test(pointerAt) ||
    !JSON_KEY.test(manifestAt)
  ) {
    return fail(400, "bad_request");
  }
  const text = (key: string) =>
    guardedR2(env, async () => {
      const o = await env.MAPS_BUCKET.get(key);
      return o ? await new Response(await o.arrayBuffer()).text() : null;
    });
  const [pointer, manifest] = await Promise.all([
    text(pointerAt),
    text(manifestAt),
  ]);
  const live = pointer === null ? null : parsePointer(pointer);
  // Not ours to interpret: the caller has its own rules for a bad pointer.
  if (pointer !== null && !live) return fail(409, "invalid_pointer");

  const key = live?.key ?? fallback;
  const { data: header, etag } = await readRange(env, key, 0, HEADER_BYTES);
  if (!etag) return fail(409, "no_etag");
  const { jsonMetadataOffset: offset, jsonMetadataLength: length } =
    bytesToHeader(header, etag);
  let metadata: { offset: number; data: ArrayBuffer } | null = null;
  if (length > 0 && length <= MAX_START_PART_BYTES) {
    const data =
      offset + length <= header.byteLength
        ? header.slice(offset, offset + length)
        : (await readRange(env, key, offset, length, etag)).data;
    metadata = { offset, data };
  }
  return bytes(
    packStart({
      pointer,
      ...(manifest === null || manifest.length <= MAX_START_PART_BYTES
        ? { manifest }
        : {}),
      key,
      etag,
      header,
      metadata,
    }),
    KEEP_JSON,
    archiveTag(etag),
  );
}

export async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  try {
    if (url.pathname.startsWith("/tile/")) return await tile(env, url);
    if (url.pathname === "/range") return await range(env, url);
    if (url.pathname === "/object") return await object(env, url);
    if (url.pathname === "/start") return await start(env, url);
    return fail(404, "not_found");
  } catch (err) {
    if (err instanceof EtagMismatch) return fail(409, "replaced");
    if (err instanceof ArchiveMissingError) return fail(404, "not_found");
    console.error("storage read failed", url.pathname, err);
    return fail(503, "storage_unavailable");
  }
}

/** One call to this Worker through its own cache, as the public Worker's are. */
type Ask = (path: string) => Promise<Response>;

/**
 * Ask for every tile worth having before anyone does (preload.ts). What is
 * cached already costs one lookup and no read, so this is safe to run often:
 * it fills the gaps a new archive, an expiry or a new place leaves.
 */
export async function preload(
  env: Env,
  ask: Ask,
  archive?: string,
): Promise<void> {
  // Both straight from the bucket: right after a switch, a remembered pointer
  // or header would send the whole run to the old archive's tiles.
  const key =
    archive ??
    (await currentArchiveNow(env, env.TILES_KEY || DEFAULT_TILES_KEY)).key;
  const header = await openArchiveUncached(env, key).getHeader();
  const etag = header.etag;
  if (!etag) return;
  const paths = [
    rangePath({
      key,
      offset: 0,
      length: HEADER_BYTES,
      version: env.TILES_VERSION,
    }),
    rangePath({
      key,
      offset: header.jsonMetadataOffset,
      length: header.jsonMetadataLength,
      etag,
    }),
    objectPath(manifestKey(env)),
    objectPath(pointerKey(env)),
    ...preloadTiles(header).map((t) => tilePath({ key, etag, ...t })),
  ];
  const seen: Record<string, number> = {};
  let next = 0;
  const work = async () => {
    for (let path = paths[next++]; path; path = paths[next++]) {
      let outcome: string;
      try {
        const res = await ask(path);
        await res.arrayBuffer();
        outcome = res.ok
          ? (res.headers.get("Cf-Cache-Status") ?? "none").toLowerCase()
          : `http_${res.status}`;
      } catch {
        outcome = "failed";
      }
      seen[outcome] = (seen[outcome] ?? 0) + 1;
    }
  };
  await Promise.all(Array.from({ length: PRELOAD_AT_ONCE }, work));
  logEvent("maps.preload", { tiles: paths.length, ...seen });
}

/** This Worker's own default entrypoint, with the cache in front of it. */
function selfAsk(ctx: ExecutionContext): Ask {
  const self = (ctx as unknown as { exports: { default: Fetcher } }).exports
    .default;
  return (path) => self.fetch(`${STORAGE_ORIGIN}${path}`);
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (request.method === "GET") return handle(request, env);
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== PRELOAD_PATH) {
      return fail(404, "not_found");
    }
    const key = url.searchParams.get("key") ?? undefined;
    if (key !== undefined && !ARCHIVE_KEY.test(key)) {
      return fail(400, "bad_request");
    }
    // Awaited: work after the response would be cut off at 30 seconds.
    await preload(env, selfAsk(ctx), key);
    return Response.json({ done: true });
  },
  async scheduled(_controller, env, ctx): Promise<void> {
    await preload(env, selfAsk(ctx));
  },
} satisfies ExportedHandler<Env>;
