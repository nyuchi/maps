import { edgeCache, primeArchive } from "./edgecache";
import { manifestKey } from "./regions/config";
import { primeManifest } from "./regions/manifest";
import { storedStart } from "./storage/client";
import { HEADER_BYTES } from "./storage/protocol";
import type { Env } from "./types";

/**
 * The first request in a data centre that holds nothing yet.
 *
 * It needs the live-archive pointer, then that archive's header, then its
 * metadata (for the TileJSON) or the regions manifest (for a tile). Each used
 * to be its own trip to the bucket's region, one after the other: about a
 * second from Asia. The storage Worker reads all of them beside the bucket and
 * sends them together. They are kept here as if each had been read on its own,
 * so nothing after this knows the difference.
 *
 * Returns the pointer object's text (null: there is none), or null when the
 * storage Worker did not answer, and then the caller reads as it did before.
 */
export async function loadStart(
  env: Env,
  archive: { key: string; pointer: string },
): Promise<{ pointer: string | null } | null> {
  // Without the data centre's cache there is nowhere to keep the parts.
  if (!edgeCache(env)) return null;
  const start = await storedStart(env, {
    ...archive,
    version: env.TILES_VERSION ?? "",
    manifest: manifestKey(env),
  });
  if (!start) return null;
  const { key, etag, header, metadata } = start;
  primeArchive(env, [
    [
      { key, offset: 0, length: HEADER_BYTES },
      { data: header, etag },
    ],
    ...(metadata
      ? [
          [
            {
              key,
              etag,
              offset: metadata.offset,
              length: metadata.data.byteLength,
            },
            { data: metadata.data, etag },
          ] as const,
        ]
      : []),
  ]);
  if (start.manifest !== undefined) primeManifest(env, start.manifest);
  return { pointer: start.pointer };
}
