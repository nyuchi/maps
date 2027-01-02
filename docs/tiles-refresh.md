# The tiles Workflow

One Cloudflare Workflow, `nyuchi-maps-tiles` (class `TilesWorkflow` in
[`src/refresh/workflow.ts`](../src/refresh/workflow.ts)), keeps the map's
OpenStreetMap data current. It is part of the `nyuchi-maps` Worker, is created
and scheduled by the deploy from `wrangler.jsonc`, and writes to R2 through the
`MAPS_BUCKET` binding, so it needs no API token, no GitHub and no server.

It does two jobs with one extract engine:

| Job       | When                                                                                     | What it writes                                                               |
| --------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `refresh` | Mondays 03:40 UTC (`40 3 * * MON`)                                                       | `tiles/basemap/<build>-<run>.pmtiles`, then the pointer `tiles/current.json` |
| `regions` | When demand queues a cell (started by the Worker), and every 30 minutes (`*/30 * * * *`) | `tiles/regions/6-<x>-<y>-<build>.pmtiles`, published through the ledger      |

Three more modes are started by hand: `dry-run`, `rollback` and `rearm` (below).

## The extract

The source is the newest Protomaps daily planet build (schema 4.x, the one
`@protomaps/basemaps` 5.x styles read), listed at
`https://build-metadata.protomaps.dev/builds.json` and read with HTTP range
requests from `build.protomaps.com`. It is never downloaded whole, and every
read must come from the same file (same ETag) or the run stops.

[`src/refresh/extract.ts`](../src/refresh/extract.ts) works in phases, each one
or more Workflow steps that keep their bulk data in temporary objects under
`tiles/tmp/<run>/` and pass only small JSON to the next step:

1. **Read the source**: header, root directory, metadata.
2. **Directories**: read the build's leaf directories that touch the regions
   and keep every tile, at every zoom from 0 to 14, whose area overlaps a
   region polygon ([`cover.ts`](../src/refresh/cover.ts): Africa and South
   East Asia from [`scripts/extract-regions.geojson`](../scripts/extract-regions.geojson),
   about 15.7 million tiles; or one z6 cell for a region build). The refresh
   also keeps the whole world from zoom 0 to 5 (1,365 tiles), so a map opened
   outside both regions shows coasts, countries and large cities, not an empty
   page. Each kept tile gets its offset in the new archive. The planet stores a
   repeated tile (open sea, empty land) once and points every copy at it; the
   new archive does the same.
3. **Leaves and root**: write the new leaf directories (a few thousand entries
   each) and a root that fits in the first 16 KiB.
4. **Copy**: stream header, root, metadata, tile data and leaf directories into
   an R2 multipart upload in 16 MiB parts, 64 MiB per step.

The new archive is clustered (tile data in tile-id order), so the serving path
reads a tile with at most one cached header read, one cached leaf read and one
tile read, as with the archive it replaces.

Every step can be retried on its own: it reads the state its predecessor
left and writes under names that are fixed by the step, so a retry repeats the
same writes. Temporary objects are removed at the end of the run, failed or not.

## The weekly refresh

1. Choose the newest build. Skip when the live archive already has it, or when
   it is the build a rollback held back. Stop when its schema is not 4.x.
2. Extract into `tiles/basemap/<build>-<run>.pmtiles`.
3. Check it: MVT, gzip, zooms 0 to 14, clustered, bounds covering both
   regions, at least 4 GB and 80 to 125% of the live archive, and z0, z8 and
   z14 tiles at ten places, and a z5 tile outside the regions, byte for byte
   equal to the build. The archive is also opened with the reader the API serves
   with.
4. Load the new archive's busiest tiles into the shared cache (best effort, see
   ARCHITECTURE.md, "Storage"), then rewrite `tiles/current.json`, only if
   nobody changed it since step 1.
5. Wait 3 minutes (every data centre picks the pointer up within about two
   minutes of its next request), then
   fetch sample tiles through the Worker. If any comes from another archive,
   fails, or the check cannot run at all, switch back (unless someone has
   moved the pointer since) and fail. `src/refresh/publish.ts` holds this
   part; `test/publish.test.ts` covers the switch, the switch back and the
   clean-up.
6. Delete refreshed archives that are neither live nor previous and were
   uploaded more than 14 days ago. `tiles/nyuchi-maps.pmtiles` is never
   deleted.

After the switch, tiles cached under the previous version answer misses for
three days while the new tiles are read and cached in the background, so the
map does not go cold (`X-Tile-Cache: previous` marks those answers).

## Region builds

Replaces the external region builder for the queue in
[`docs/ondemand-regions.md`](ondemand-regions.md): a run claims up to three
queued cells from the `DemandLedger`, cuts each from the newest build,
refuses one over 1 GiB, and publishes it with the ledger's `complete`, which
checks the archive and writes `tiles/regions.json`. A failure goes back to the
ledger with `fail`, which retries with back-off and marks the cell dead after
four attempts. The ledger's lease keeps two builders from taking the same
cell, so the old builder can keep running until it is switched off.

## Refreshing stored regions

Stored regions follow the weekly refresh. Once the new main archive is live and
checked, every region older than it is due, and the half-hourly `regions` runs
bring them up to the newest build, up to three a run, oldest first, after any
cell somebody is waiting for ([`src/refresh/regions.ts`](../src/refresh/regions.ts)).
If the main refresh fails or is rolled back, the regions are not due either.

Each region is on its own: a failure touches neither the main archive's pointer
nor the next region.

1. `claimRefresh` picks the region and leases it. The cell stays `done`, so the
   map serves the old archive throughout and the demand queue does not see it.
2. Extract into `tiles/regions/6-<x>-<y>-<build>.pmtiles`, beside the old file.
3. Check it: MVT, gzip, zooms 0 to 14, clustered, bounds covering the cell, 80
   to 125% of the archive it replaces, and z0, z6, z10 and z14 tiles at five
   places in the cell byte for byte equal to the build.
4. `completeRefresh` writes the new manifest. The edge cache key has the archive's
   name in it, so the old tiles are retired with it.
5. Fetch the same tiles through the Worker, reading the manifest from the bucket.
   If one is missing or comes from another archive, or the check cannot run,
   `revertRefresh` puts the old archive back in the manifest.
6. Delete archives that a refresh replaced more than 14 days ago, and that the
   manifest does not name. Nothing else under `tiles/regions/` is ever deleted.

A region that fails steps 2 to 4 is tried again after 5 minutes, 30 minutes and 3
hours, then, like one that was switched back, left on its old data until the
next weekly build. That last failure logs `maps.refresh` with `result = failed`
and the `cell`; an earlier one logs `result = retry`.

What it costs grows with the number of regions. In January 2027 there were
eight, 2.1 GB in all: about 2 GB read from Protomaps and written to R2 a week,
and at most 4 GB of replaced files kept at a time. It uses no GitHub minutes.

## By hand

From the dashboard (Workers & Pages, Workflows, `nyuchi-maps-tiles`, Trigger)
or with Wrangler:

```sh
npx wrangler workflows trigger nyuchi-maps-tiles '{"mode":"dry-run"}'
npx wrangler workflows trigger nyuchi-maps-tiles '{"mode":"refresh","build":"20261220","force":true}'
npx wrangler workflows trigger nyuchi-maps-tiles '{"mode":"rollback"}'
npx wrangler workflows trigger nyuchi-maps-tiles '{"mode":"rearm"}'
npx wrangler workflows trigger nyuchi-maps-tiles '{"mode":"rearm","cell":"6/50/31"}'
```

- `dry-run` cuts the z6 cell around Harare from the newest build into a
  temporary object, compares the sample tiles with the build, reports, and
  deletes it. It changes nothing the map uses: the first thing to run after a
  deploy.
- `rollback` points the map back at the previous archive under a fresh
  version, and the weekly run skips builds up to the rolled-back one.
- `rearm` retries a region that failed four times, or once for good, and so is
  marked dead: demand never brings it back by itself. Without a `cell` it only
  lists the dead ones, each with its last error. With one, it puts the cell
  back in the queue with its attempts reset and builds the queue at once. The
  run's output gives the cell's `state` afterwards: `done`, or `pending` or
  `dead` with the reason in `last_error`. It refuses a cell that is not dead,
  and retrying a region over 1 GiB fails again for the same reason. It needs no
  token and no server.

## Watching it

Each run logs one line, `{"event":"maps.refresh","mode":...,"result":"ok"|"failed",...}`,
to Workers Observability; an alert on `result = failed` is the owner's to add.
The Workflow's run history in the dashboard shows every step, its output and
its retries.

## Limits that matter

Workers Paid is assumed: the Free plan's 1,024 steps and 10 ms of CPU would
not carry a 7.8 GB extract. A weekly run is about 200 to 300 steps, each well
under the default 30 seconds of CPU, and a few thousand subrequests in all.

Memory is the tight one: a Worker has 128 MB. The full extract keeps about 8 to
10 million directory entries (32 bytes each in a list, more as objects), so no
step may hold them all. `entriesPerChunk` ends a walk step at the first leaf
that reaches it, `entriesPerLeafStep` bounds the leaves steps, and
`walkBytesPerStep` bounds what one read brings in; all three are in
`DEFAULT_LIMITS` in `src/refresh/extract.ts`. Run over a made-up planet of 8.5
million entries, no step peaks above about 80 MB, garbage included. A dry run of
one city is too small to show a problem here: raise a limit only after a
full-size measurement.
