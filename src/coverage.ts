import { DEFAULT_TILES_KEY } from "./archive";
import { currentArchive } from "./current";
import { regionsOn } from "./regions/config";
import { loadManifest } from "./regions/manifest";
import type { Env } from "./types";

/** What the map holds in full and how old its data is (GET /coverage.json). */
export interface Coverage {
  /** The main archive: the areas in scripts/extract-regions.geojson. */
  main: { build: string | null };
  /** The areas added on demand, each one zoom 6 tile. */
  added: Array<{ tile: string; build: string | null; bytes: number }>;
}

/** "20261227" as "2026-12-27"; null for anything that is not a build date. */
export function buildDate(build: string | undefined): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(build ?? "");
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * Both reads are the ones a tile makes, with the same copies in front of the
 * bucket, so asking for the coverage costs no more than a tile does.
 */
export async function coverage(env: Env): Promise<Coverage> {
  const [live, state] = await Promise.all([
    currentArchive(env, DEFAULT_TILES_KEY),
    regionsOn(env) ? loadManifest(env) : null,
  ]);
  return {
    main: { build: buildDate(live.build) },
    added: (state?.manifest.regions ?? []).map((r) => ({
      tile: r.cell,
      build: buildDate(r.build),
      bytes: r.bytes,
    })),
  };
}
