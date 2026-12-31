#!/usr/bin/env python3
"""Build the satellite or terrain archive from open data.

  python3 -m venv .venv && .venv/bin/pip install -r scripts/build-raster.requirements.txt
  .venv/bin/python scripts/build-raster.py terrain   --zoom 10 --out terrain.pmtiles
  .venv/bin/python scripts/build-raster.py satellite --zoom 10 \
      --detail 25.2,-22.45,33.1,-15.6 --detail-zoom 14 --out satellite.pmtiles

It only reads public files and writes one local PMTiles v3 archive. Putting the
archive in the bucket is a separate step, for the owner (docs/raster-sources.md).

  satellite  ESA WorldCover Sentinel-2 RGBNIR yearly median, 2021, 10 m, CC BY 4.0
             256 px lossy WebP picture tiles
  terrain    Copernicus DEM GLO-30, 30 m, free licence with a required notice
             512 px lossless WebP, Terrarium encoding (raster-dem)

`--zoom` covers every region in scripts/extract-regions.geojson (or --bbox).
`--detail` adds one box down to `--detail-zoom`. A source file that does not
exist is sea; any other read failure stops the build, so an archive is never
published with a hole that a network error made.
"""

import argparse
import io
import json
import math
import os
import sqlite3
import sys
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

os.environ.setdefault("AWS_NO_SIGN_REQUEST", "YES")
os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
os.environ.setdefault("GDAL_HTTP_MULTIPLEX", "YES")
os.environ.setdefault("GDAL_HTTP_MAX_RETRY", "4")

import numpy as np
import rasterio
from affine import Affine
from PIL import Image
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer
from rasterio.errors import RasterioIOError
from rasterio.transform import from_bounds
from rasterio.warp import Resampling, reproject
from rasterio.windows import Window
from shapely import box, union_all
from shapely.geometry import shape

RADIUS = 6378137.0
HALF = RADIUS * math.pi
BLOCK = 8  # tiles along one side of a unit of work
NODATA = -9999.0

KINDS = {
    # pixels per degree, half-pixel offset of the grid, bands, tile size
    "satellite": {"ppd": 12000, "offset": 0.0, "bands": 3, "size": 256},
    "terrain": {"ppd": 3600, "offset": 0.5, "bands": 1, "size": 512},
}


def cell_url(kind: str, lat: int, lon: int) -> str:
    ns = f"{'S' if lat < 0 else 'N'}{abs(lat):02d}"
    ew = f"{'W' if lon < 0 else 'E'}{abs(lon):03d}"
    if kind == "satellite":
        return (
            "https://esa-worldcover-s2.s3.eu-central-1.amazonaws.com/rgbnir/2021/"
            f"{ns}/ESA_WorldCover_10m_2021_v200_{ns}{ew}_S2RGBNIR.tif"
        )
    name = f"Copernicus_DSM_COG_10_{ns}_00_{ew}_00_DEM"
    return f"https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com/{name}/{name}.tif"


def tile_xy(lon: float, lat: float, z: int) -> tuple[float, float]:
    n = 2**z
    y = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n
    return (lon + 180) / 360 * n, y


def tile_bounds(x: int, y: int, z: int) -> tuple[float, float, float, float]:
    c = 2 * HALF / 2**z
    return -HALF + x * c, HALF - (y + 1) * c, -HALF + (x + 1) * c, HALF - y * c


def lonlat(x: float, y: float) -> tuple[float, float]:
    lat = math.degrees(2 * math.atan(math.exp(y / RADIUS)) - math.pi / 2)
    return math.degrees(x / RADIUS), lat


def tone(a: np.ndarray) -> np.ndarray:
    """Surface reflectance (x 10,000) to a natural-looking 8-bit picture."""
    return (np.clip(a / 2800, 0, 1) ** 0.75 * 255 + 0.5).astype("u1")


def encode_dem(h: np.ndarray, z: int) -> np.ndarray:
    """Terrarium, rounded to what the zoom can show, which halves the size."""
    q = 2.0 ** (19 - z) / 256
    v = np.round(h / q) * q + 32768
    i = np.floor(v)
    return np.dstack([i // 256, i % 256, np.floor((v - i) * 256)]).astype("u1")


def decode_dem(a: np.ndarray) -> np.ndarray:
    a = a.astype("f8")
    return a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768


def webp(kind: str, a: np.ndarray) -> bytes:
    out = io.BytesIO()
    if kind == "satellite":
        Image.fromarray(a).save(out, "WEBP", quality=72, method=4)
    else:
        Image.fromarray(a).save(out, "WEBP", lossless=True, method=4, exact=True)
    return out.getvalue()


_missing: set[str] = set()


def open_cell(url: str):
    """The dataset, or None when the publisher has no such file (sea)."""
    if url in _missing:
        return None
    for attempt in range(4):
        try:
            return rasterio.open(url)
        except RasterioIOError as e:
            if "404" in str(e) or "does not exist" in str(e):
                _missing.add(url)
                return None
            if attempt == 3:
                raise
            time.sleep(2**attempt)


def read_block(job):
    """All tiles of one block: one mosaic in degrees, then one reprojection, so
    that no seam appears where two source files meet."""
    kind, bx, by, nx, ny, z = job
    k = KINDS[kind]
    size, bands, ppd = k["size"], k["bands"], k["ppd"]
    left, _, _, top = tile_bounds(bx, by, z)
    _, bottom, right, _ = tile_bounds(bx + nx - 1, by + ny - 1, z)
    w, h = nx * size, ny * size
    lon0, lat0 = lonlat(left, bottom)
    lon1, lat1 = lonlat(right, top)
    # The coarsest overview that is still finer than the output.
    f = 1
    while f < 16 and 2 * f / ppd <= (lon1 - lon0) / w:
        f *= 2
    n = ppd // f
    pad = 2
    c0, c1 = math.floor(lon0 * n) - pad, math.ceil(lon1 * n) + pad
    r0, r1 = math.floor(-lat1 * n) - pad, math.ceil(-lat0 * n) + pad
    src = np.full((bands, r1 - r0, c1 - c0), NODATA, "f4")
    found = False
    for lat in range(math.floor(-r1 / n), math.ceil(-r0 / n)):
        for lon in range(math.floor(c0 / n), math.ceil(c1 / n)):
            top_row, left_col = -(lat + 1) * n, lon * n
            a0, a1 = max(r0, top_row), min(r1, top_row + n)
            b0, b1 = max(c0, left_col), min(c1, left_col + n)
            if a0 >= a1 or b0 >= b1:
                continue
            d = open_cell(cell_url(kind, lat, lon))
            if d is None:
                continue
            with d:
                if (d.width, d.height) != (ppd, ppd):
                    raise SystemExit(f"unexpected grid in {d.name}")
                win = Window(
                    (b0 - left_col) * f, (a0 - top_row) * f, (b1 - b0) * f, (a1 - a0) * f
                )
                got = d.read(
                    list(range(1, bands + 1)),
                    window=win,
                    out_shape=(bands, a1 - a0, b1 - b0),
                    resampling=Resampling.average if f > 1 else Resampling.nearest,
                ).astype("f4")
            if kind == "satellite":
                got[:, (got == 0).all(axis=0)] = NODATA
            src[:, a0 - r0 : a1 - r0, b0 - c0 : b1 - c0] = got
            found = True
    if not found:
        return []
    off = k["offset"] / ppd
    dst = np.full((bands, h, w), NODATA, "f4")
    reproject(
        src,
        dst,
        src_transform=Affine(1 / n, 0, c0 / n - off, 0, -1 / n, -r0 / n + off),
        src_crs="EPSG:4326",
        dst_transform=from_bounds(left, bottom, right, top, w, h),
        dst_crs="EPSG:3857",
        src_nodata=NODATA,
        dst_nodata=NODATA,
        resampling=Resampling.bilinear,
    )
    out = []
    for j in range(ny):
        for i in range(nx):
            t = dst[:, j * size : (j + 1) * size, i * size : (i + 1) * size]
            empty = t[0] == NODATA
            if empty.all():
                continue
            t = np.where(t == NODATA, 0, t)
            px = tone(np.moveaxis(t, 0, -1)) if kind == "satellite" else encode_dem(t[0], z)
            out.append((z, bx + i, by + j, webp(kind, px)))
    return out


def make_parent(job):
    kind, z, x, y, children = job
    size = KINDS[kind]["size"]
    dims = (size * 2, size * 2, 3) if kind == "satellite" else (size * 2, size * 2)
    full = np.zeros(dims, "f8")
    for (dx, dy), data in children:
        a = np.asarray(Image.open(io.BytesIO(data)).convert("RGB"))
        full[dy * size : (dy + 1) * size, dx * size : (dx + 1) * size] = (
            a if kind == "satellite" else decode_dem(a)
        )
    m = (full[::2, ::2] + full[1::2, ::2] + full[::2, 1::2] + full[1::2, 1::2]) / 4
    px = (m + 0.5).astype("u1") if kind == "satellite" else encode_dem(m, z)
    return z, x, y, webp(kind, px)


def blocks(kind, area, z):
    west, south, east, north = area.bounds
    x0, y0 = tile_xy(west, north, z)
    x1, y1 = tile_xy(east, south, z)
    x0, y0, x1, y1 = int(x0), int(y0), math.ceil(x1) - 1, math.ceil(y1) - 1
    for by in range(y0, y1 + 1, BLOCK):
        for bx in range(x0, x1 + 1, BLOCK):
            nx, ny = min(BLOCK, x1 - bx + 1), min(BLOCK, y1 - by + 1)
            l, _, _, t = tile_bounds(bx, by, z)
            _, b, r, _ = tile_bounds(bx + nx - 1, by + ny - 1, z)
            if area.intersects(box(*lonlat(l, b), *lonlat(r, t))):
                yield kind, bx, by, nx, ny, z


def build(kind, base, base_zoom, detail, detail_zoom, workers, db):
    db.execute("CREATE TABLE IF NOT EXISTS t (z INT, x INT, y INT, d BLOB, PRIMARY KEY (z, x, y))")
    db.execute("CREATE TABLE IF NOT EXISTS done (job TEXT PRIMARY KEY)")
    db.execute("CREATE TABLE IF NOT EXISTS made (kind TEXT, args TEXT)")
    args = repr((base.bounds, base_zoom, detail and detail.bounds, detail_zoom))
    row = db.execute("SELECT kind, args FROM made").fetchone()
    if row is None:
        db.execute("INSERT INTO made VALUES (?, ?)", (kind, args))
    elif row != (kind, args):
        raise SystemExit("--work holds a build with other settings")
    put = "INSERT OR REPLACE INTO t VALUES (?, ?, ?, ?)"
    passes = [(base, base_zoom, 0)]
    if detail is not None:
        # Detail first and only above the base zoom: the base pass owns the rest.
        passes.insert(0, (detail, detail_zoom, base_zoom + 1))
    with ProcessPoolExecutor(workers) as pool:
        for area, top, low in passes:
            every = list(blocks(kind, area, top))
            seen = {j for (j,) in db.execute("SELECT job FROM done")}
            jobs = [j for j in every if repr(j) not in seen]
            started, before = time.time(), len(every) - len(jobs)
            for i, (job, tiles) in enumerate(zip(jobs, pool.map(read_block, jobs)), 1):
                db.executemany(put, tiles)
                db.execute("INSERT INTO done VALUES (?)", (repr(job),))
                if i % 20 == 0 or i == len(jobs):
                    db.commit()
                if i % 100 == 0 or i == len(jobs):
                    print(f"z{top}: {before + i}/{len(every)} blocks, {time.time() - started:.0f}s", flush=True)
            for z in range(top - 1, low - 1, -1):
                groups = {}
                for x, y in db.execute("SELECT x, y FROM t WHERE z = ?", (z + 1,)):
                    groups.setdefault((x // 2, y // 2), []).append((x, y))
                todo = sorted(groups.items())
                for at in range(0, len(todo), 2048):
                    part = []
                    for (x, y), kids in todo[at : at + 2048]:
                        q = "SELECT d FROM t WHERE z = ? AND x = ? AND y = ?"
                        ch = [((a % 2, b % 2), db.execute(q, (z + 1, a, b)).fetchone()[0]) for a, b in kids]
                        part.append((kind, z, x, y, ch))
                    db.executemany(put, pool.map(make_parent, part, chunksize=16))
                db.commit()


def write_archive(kind, db, out, bounds, max_zoom):
    index = sorted((zxy_to_tileid(z, x, y), z, x, y) for z, x, y in db.execute("SELECT z, x, y FROM t"))
    if not index:
        raise SystemExit("no tiles: is the area on land?")
    west, south, east, north = bounds
    with open(out, "wb") as f:
        w = Writer(f)
        for tid, z, x, y in index:
            w.write_tile(tid, db.execute("SELECT d FROM t WHERE z = ? AND x = ? AND y = ?", (z, x, y)).fetchone()[0])
        w.finalize(
            {
                "tile_type": TileType.WEBP,
                "tile_compression": Compression.NONE,
                "min_zoom": 0,
                "max_zoom": max_zoom,
                "min_lon_e7": int(west * 1e7),
                "min_lat_e7": int(south * 1e7),
                "max_lon_e7": int(east * 1e7),
                "max_lat_e7": int(north * 1e7),
                "center_zoom": 6,
                "center_lon_e7": int((west + east) / 2 * 1e7),
                "center_lat_e7": int((south + north) / 2 * 1e7),
            },
            {"name": f"Nyuchi Maps {kind}"},
        )


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("kind", choices=sorted(KINDS))
    p.add_argument("--zoom", type=int, required=True)
    p.add_argument("--bbox", help="west,south,east,north instead of the regions file")
    p.add_argument("--detail", help="west,south,east,north")
    p.add_argument("--detail-zoom", type=int)
    p.add_argument("--workers", type=int, default=2 * (os.cpu_count() or 1))
    p.add_argument("--work", help="keep finished blocks here, so that a stopped build can go on")
    p.add_argument("--out", required=True)
    a = p.parse_args()
    if bool(a.detail) != bool(a.detail_zoom) or (a.detail_zoom or 99) <= a.zoom:
        p.error("--detail needs --detail-zoom, above --zoom")
    parse = lambda s: box(*map(float, s.split(",")))
    if a.bbox:
        base = parse(a.bbox)
    else:
        g = json.loads((Path(__file__).parent / "extract-regions.geojson").read_text())
        feats = g["features"] if g["type"] == "FeatureCollection" else [g]
        base = union_all([shape(x.get("geometry", x)) for x in feats])
    detail = parse(a.detail) if a.detail else None
    started = time.time()
    with tempfile.TemporaryDirectory(dir=Path(a.out).resolve().parent) as tmp:
        db = sqlite3.connect(a.work or Path(tmp) / "tiles.db")
        build(a.kind, base, a.zoom, detail, a.detail_zoom, a.workers, db)
        write_archive(a.kind, db, a.out, base.bounds, a.detail_zoom or a.zoom)
        for z, n, b in db.execute("SELECT z, count(*), sum(length(d)) FROM t GROUP BY z ORDER BY z"):
            print(f"z{z}: {n} tiles, {b / 1e6:.1f} MB, {b / n / 1e3:.1f} kB each")
        db.close()
    print(f"{a.out}: {os.path.getsize(a.out) / 1e6:.1f} MB in {time.time() - started:.0f}s")


if __name__ == "__main__":
    sys.exit(main())
