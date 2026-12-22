import { logEvent } from "../regions/config";
import { loadAll } from "./load";
import { PRELOAD_PATH, STORAGE_ORIGIN } from "./protocol";

/**
 * The regional preloader: fills the storage Worker's cache for one part of the
 * world (docs/ARCHITECTURE.md, "Preloading").
 *
 * That cache is shared within a region, not across the world, and it is filled
 * where the call is made from. A schedule runs wherever Cloudflare has room, so
 * it only starts the run: the work is a `fetch` to this same Worker, because
 * that is what `placement` moves to the region (wrangler.preload.jsonc has one
 * Worker per place). None has a public address.
 */
export interface RegionEnv {
  /** The storage Worker, with its cache in front of it. */
  STORAGE: Fetcher;
  /** This Worker, so that the run is placed. */
  SELF: Fetcher;
  /** Name of the place, for the log. */
  REGION: string;
}

/**
 * Three-letter code of the data centre this runs in. `placement` is a hint, so
 * the log says where the run really was. Null when it cannot be read.
 */
async function dataCentre(): Promise<string | null> {
  try {
    const res = await fetch("https://www.cloudflare.com/cdn-cgi/trace", {
      signal: AbortSignal.timeout(5000),
    });
    return /^colo=([A-Z]{3})$/m.exec(await res.text())?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function run(
  env: RegionEnv,
  where: () => Promise<string | null> = dataCentre,
): Promise<Response> {
  const list = await env.STORAGE.fetch(`${STORAGE_ORIGIN}${PRELOAD_PATH}`);
  if (!list.ok) {
    console.error("preload list unavailable", env.REGION, list.status);
    return Response.json({ error: "storage_unavailable" }, { status: 503 });
  }
  const paths = await list.json<string[]>();
  const [colo, seen] = await Promise.all([
    where(),
    loadAll(paths, (path) => env.STORAGE.fetch(`${STORAGE_ORIGIN}${path}`)),
  ]);
  logEvent("maps.preload", { region: env.REGION, colo, ...seen });
  return Response.json({ done: true });
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method !== "POST" || pathname !== PRELOAD_PATH) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    return run(env);
  },
  async scheduled(_controller, env): Promise<void> {
    const res = await env.SELF.fetch(`${STORAGE_ORIGIN}${PRELOAD_PATH}`, {
      method: "POST",
    });
    if (!res.ok) throw new Error(`preload of ${env.REGION}: ${res.status}`);
  },
} satisfies ExportedHandler<RegionEnv>;
