# Building a regional PMTiles extract

This documents how to produce the archive the map page shows: all of Africa
(with Madagascar and the nearby islands) and South East Asia. The weekly
workflow `.github/workflows/tiles-refresh.yml` runs these same steps on its own
(see "Refreshing" below); this page is for running them by hand. An extract reads only the byte ranges it needs
from the remote Protomaps build, so it downloads a few tens of MB, not the
planet. Do not download a full planet file for this.

Run it on a machine with disk and network of your choosing, not in CI.

## 1. Get the `pmtiles` CLI

Download a release binary from <https://github.com/protomaps/go-pmtiles/releases>
(Apache-2.0 / BSD; check its licence file) and put it on your `PATH`.
`pmtiles version` should answer.

## 2. Pick a build

Protomaps publishes daily planet builds. Look at the current list at
<https://maps.protomaps.com/builds/> and note the file name, for example
`20261001.pmtiles`. The source URL has the form
`https://build.protomaps.com/<DATE>.pmtiles`. Confirm the URL on that page
before you rely on it.

## 3. Extract the regions

[`extract-regions.geojson`](extract-regions.geojson) holds two features. The
first is "Africa":
the mainland with a sea margin, Madagascar, Cape Verde, the Canaries and
Madeira, the Gulf of Guinea islands, the Comoros, the Seychelles and the
Mascarenes (bounding box `-26.5,-35.5,64.5,37.6`). It leaves out Europe and
most of Arabia; remote islands such as St Helena and Ascension are not in it.
The second is "South East Asia": a polygon from Myanmar and Thailand through
Vietnam, the Philippines, Malaysia, Singapore and Indonesia to the Papua
border (bounding box `92,-11.5,141.5,28.6`, trimmed so most of southern China
is out). The map page opens on a frame that shows both and a test keeps that
frame inside the files' bounding box, so change both together.

Always dry-run first: it prints the tile count and the bytes it would
download, and downloads nothing.

```sh
BUILD=20261001   # a date from the builds page

pmtiles extract "https://build.protomaps.com/${BUILD}.pmtiles" nyuchi-maps.pmtiles \
  --region=scripts/extract-regions.geojson \
  --maxzoom=14 \
  --dry-run

# Happy with the numbers? Run it again without --dry-run.
```

Measured for the Africa feature alone, with `--dry-run` against build
`20261126` (the Protomaps build size changes a little every day). The real
extract of both features at `--maxzoom=14` from build `20261127` is 7.8 GB
(8.1 GB downloaded, 4.5 minutes):

| `--maxzoom` | Tiles in archive | Archive size | Downloaded |
| ----------- | ---------------- | ------------ | ---------- |
| 12          | 451,373          | 1.3 GB       | 1.4 GB     |
| 13          | 1,572,108        | 2.8 GB       | 3.0 GB     |
| 14          | 5,167,792        | 5.4 GB       | 5.7 GB     |
| 15          | 16,149,797       | 12 GB        | 13 GB      |

`--maxzoom=14` is the recommended trade-off (street level). The real run
takes minutes on a good link. R2 objects over about 300 MB need an
S3-compatible client (see step 6).

## 4. Check it

```sh
pmtiles show nyuchi-maps.pmtiles        # header: type mvt, tile compression gzip, zooms, bounds
pmtiles verify nyuchi-maps.pmtiles
```

The Worker expects a PMTiles v3 archive of MVT tiles with gzip tile compression
(what Protomaps builds use). It passes the tile bytes through compressed, so
brotli or zstd archives are refused with a 500.

## 5. Fonts and sprites

The styles use the `Noto Sans Regular`, `Noto Sans Medium`,
`Noto Sans Italic` and `Noto Sans Devanagari Regular v1` font stacks and the
`light` and `dark` sprites. Take the
prebuilt glyph PBFs and sprites from
<https://github.com/protomaps/basemaps-assets> (check their licence, see
`NOTICE`) and lay them out as:

```text
fonts/OFL.txt          (copy of licenses/OFL-1.1-Noto-Sans.txt)
fonts/Noto Sans Regular/0-255.pbf ...
fonts/Noto Sans Medium/...  fonts/Noto Sans Italic/...
fonts/Noto Sans Devanagari Regular v1/...
sprites/light.json   sprites/light.png   sprites/light@2x.json   sprites/light@2x.png
sprites/dark.json    sprites/dark.png    sprites/dark@2x.json    sprites/dark@2x.png
```

## 6. Upload (owner only)

The bucket does not exist yet; creating it, and the cost, need the owner's
approval. Once it exists, with its real name in place of `<bucket>`:

```sh
npx wrangler r2 object put "<bucket>/tiles/nyuchi-maps.pmtiles" \
  --file nyuchi-maps.pmtiles --content-type application/octet-stream --remote
```

Do the same for each font and sprite object. Large files (over about 300 MB)
need an S3-compatible client such as `rclone` instead of `wrangler`.

## Refreshing

The workflow `.github/workflows/tiles-refresh.yml` refreshes the archive every
Monday and needs nobody (see `docs/ARCHITECTURE.md`, "Data and updates"). It
never overwrites the live archive: each run uploads under a new key,
`tiles/basemap/<build>-<run>.pmtiles`, and switches by rewriting the pointer
`tiles/current.json`, whose `version` is the edge cache key segment. No deploy
is needed and a deploy does not undo it.

By hand, from the Actions tab ("Refresh map tiles", Run workflow):

- `refresh` with a `build` date picks that build instead of the newest
  (Protomaps keeps the past week's builds); `force` refreshes even when the
  live archive is already that build.
- `dry-run` extracts and checks without touching R2.
- `rollback` points the map back at the previous archive.

It needs the GitHub Environment `tiles-refresh` with the secrets
`R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` (an R2 API token with Object Read
& Write on the bucket `nyuchi-maps` only) and the variable
`CLOUDFLARE_ACCOUNT_ID`.

Without the workflow, a manual refresh is: upload the new archive under a new
key, then write `tiles/current.json` with that `key`, a new `version` and the
old pair as `previous`. Uploading over the live key is not safe: edge-cached
tiles live for up to 30 days and are keyed by the version, not the object.
