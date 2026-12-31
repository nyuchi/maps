import { DEFAULT_TILES_KEY } from "./archive";
import { currentArchive, type Pointer } from "./current";
import type { Env } from "./types";

/**
 * A tile source is one PMTiles archive in the bucket: the street map (the
 * default), a satellite picture and the shape of the land. Another one (for
 * example Kweli places) is an archive and an entry here, with no change to the
 * request path.
 */
export interface SourceDef {
  /** URL-safe id, used in `/v1/sources/{id}/...`. */
  readonly id: string;
  /** Name of the var holding this archive's object key (optional override). */
  readonly keyVar?: "TILES_KEY";
  /** Key used when there is no var, or it is unset. */
  readonly defaultKey: string;
  /** Ids from src/credits.ts shown for this source; all credits when unset. */
  readonly creditIds?: readonly string[];
  /**
   * The live archive is named by the pointer object (src/current.ts), with
   * TILES_KEY and TILES_VERSION as the fallback. Only the base map has one.
   */
  readonly pointer?: boolean;
  /**
   * Keys this source's cached tiles, for an archive that has no pointer. Name
   * the archive and the version together: a new build is a new key here.
   */
  readonly version?: string;
}

export const DEFAULT_SOURCE_ID = "basemap";

export const SOURCES: Readonly<Record<string, SourceDef>> = {
  [DEFAULT_SOURCE_ID]: {
    id: DEFAULT_SOURCE_ID,
    keyVar: "TILES_KEY",
    defaultKey: DEFAULT_TILES_KEY,
    pointer: true,
  },
  // Built by scripts/build-raster.py from open data (docs/raster-sources.md).
  satellite: {
    id: "satellite",
    defaultKey: "tiles/satellite/2021-1.pmtiles",
    version: "2021-1",
    creditIds: ["nyuchi-maps", "worldcover"],
  },
  terrain: {
    id: "terrain",
    defaultKey: "tiles/terrain/glo30-1.pmtiles",
    version: "glo30-1",
    creditIds: ["nyuchi-maps", "copernicus-dem"],
  },
};

export function sourceKey(env: Env, def: SourceDef): string {
  return (def.keyVar && env[def.keyVar]) || def.defaultKey;
}

/**
 * The archive a request reads, and the version that keys its cached tiles:
 * the pointer's for the base map when there is one, else the source's own,
 * else the vars'.
 */
export async function resolveSource(
  env: Env,
  def: SourceDef,
): Promise<Pointer> {
  if (def.pointer) return currentArchive(env, sourceKey(env, def));
  return {
    key: sourceKey(env, def),
    version: def.version ?? env.TILES_VERSION ?? "",
  };
}
