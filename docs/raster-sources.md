# The satellite and terrain archives

Two of the map's sources are pictures, not vector tiles. Both are cut from open
data by [`scripts/build-raster.py`](../scripts/build-raster.py) into one PMTiles
v3 file each, and served from the bucket like the street map.

| Source      | What it is                                  | Data                                                                             | Licence                           |
| ----------- | ------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------- |
| `satellite` | Colour picture, lossy WebP, 256 px          | ESA WorldCover Sentinel-2 RGBNIR yearly median, 2021, 10 m (`esa-worldcover-s2`) | CC BY 4.0, credit required        |
| `terrain`   | Elevation, lossless WebP, Terrarium, 512 px | Copernicus DEM GLO-30, 30 m (`copernicus-dem-30m`)                               | Free licence, set notice required |

Both are public AWS buckets in Frankfurt, read without an account. Python is
used here because the job is a one-off cut of raster files, not part of the API;
nothing in it ships in a Worker.

## What the pictures can and cannot show

- **Satellite** is the middle value of a whole year of passes, so clouds drop
  out. It shows blocks, fields, rivers and roads. It does not show cars, people
  or anything newer than 2021.
- **Terrain** is the height of the surface, tree tops and roofs included. It is
  for hill shading and 3D, never for surveying, flight or flood decisions.

Sentinel-2 cloudless by EOX looks similar and is not used: its later years are
CC BY-NC-SA, which rules out Nyuchi's own products.

## Building

A stopped build goes on from where it was when `--work` names a file.

```sh
python3 -m venv .venv
.venv/bin/pip install -r scripts/build-raster.requirements.txt

.venv/bin/python scripts/build-raster.py terrain --zoom 10 \
  --work terrain.db --out terrain.pmtiles

.venv/bin/python scripts/build-raster.py satellite --zoom 10 \
  --detail=25.2,-22.45,33.1,-15.6 --detail-zoom 14 \
  --work satellite.db --out satellite.pmtiles
```

`--zoom` covers the regions in `scripts/extract-regions.geojson` (Africa and
South East Asia). `--detail` takes one box deeper; the box above is Zimbabwe. A
source file the publisher does not have is sea. Any other failed read stops the
build, so a network error can never leave a hole in the map.

Sizes, worked out from part of each build (the workflow prints the real ones):
about 3.5 GB for terrain and 1.5 GB for satellite. R2 storage is $0.015 a GB each
month ($0.0185 from 15 March 2027), so both together cost about 8 to 10 US cents
a month. R2 charges nothing for traffic out. Satellite at zoom 14 for every
region would be about 80 GB, or $1.20 to $1.50 a month.

## Putting an archive in the bucket

This needs the owner's yes: it adds storage. Run the **Build raster archive**
workflow ([`build-raster.yml`](../.github/workflows/build-raster.yml)) by hand
from `main`. With `upload` off it only builds and prints the sizes. With
`upload` on it checks first that the token may write to the bucket and that the
name is free, builds, and stores `tiles/<kind>/<version>.pmtiles`. It never
replaces an object. `CLOUDFLARE_API_TOKEN` needs `Workers R2 Storage Write`.

A new build gets a new version, and goes live when `src/sources.ts` (and
`sources.rs` in the Rust port) names it. That order matters: store the archive
first, then merge the change that reads it. A source whose archive is missing
answers `503`.
