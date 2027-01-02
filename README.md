# Nyuchi Maps

Nyuchi Maps is Nyuchi infrastructure: the base map for every Mukoko app and
every Nyuchi product. It owns the tiles, styles, fonts, sprites and the credits
that go with them. It is not a weather feature; weather overlays (for example
the Tomorrow.io tiles served by `mukoko-weather-tiles`) are a separate product
and are out of scope here.

It is a small TypeScript Cloudflare Worker over one R2 bucket. A single
[PMTiles](https://docs.protomaps.com/pmtiles/) archive (v3) holds the whole map;
the Worker answers tile requests with HTTP range reads against it. There is no
tile server to run.

Host: `maps.nyuchi.com` (owner-confirmed). It is configuration, not code:
`PUBLIC_BASE_URL` in `wrangler.jsonc`. The `maps.nyuchi.com` custom-domain route
is enabled there, so every deploy of `main` serves it.

## The map

`GET /` is a map for people: all of Africa (with Madagascar and the nearby islands) and
South East Asia, in a light, a dark, a satellite and a terrain style. It follows the system colour scheme, remembers a
manual choice in `localStorage` (no cookies), and has zoom, rotate, locate-me
and scale controls. The credits shown on it come from the TileJSON, never from
the page. It is mobile-first and keyboard accessible, and follows the Bundu
floor (45px touch targets, 24px on desktop, 17px body on touch). There is no
search box: a geocoder would need a third-party service or a gazetteer this
Worker does not have, so it is left out.

MapLibre GL JS (pinned, BSD-3-Clause) is vendored and served by the Worker
itself. The pages ship with a strict Content-Security-Policy (`self`, a worker,
`data:` icons), with one exception: the Cloudflare Web Analytics script, which
counts page views and load times without cookies. `/embed/` does not allow it,
so a map framed in another site contacts no other host.

To use the same map in your own app, point MapLibre at the style. Any website may
read it from the browser: CORS is open, there is no key, and there is no list to
join first.

```js
new maplibregl.Map({
  container: "map",
  style: "https://maps.nyuchi.com/v1/styles/light.json", // or dark, satellite, terrain
});
```

What a caller should know:

- **Limit:** 10,000 requests a minute per IP address (per /64 network on IPv6) on `/v1`. Tiles, glyphs and
  sprites served from the edge cache do not count. Over the limit the answer is
  `429` with `Retry-After: 60`. Requests signed with `X-Nyuchi-Origin` (our
  own servers) are not limited by address. A separate limit against floods
  counts every request, cached or not: 5,000 in 10 seconds from one address,
  then `429` for 10 seconds.
- **A busy app:** many users can share one address (a mobile network, an office),
  and a server that fetches for its users has one address too. Keep a copy of
  what you fetch, and if you still need more room, open an issue in this
  repository and say roughly how many requests a minute you expect.
- **Outages:** if storage is slow or failing the answer is `503` with
  `Retry-After`; cached tiles keep being served. See docs/ARCHITECTURE.md,
  "Resilience".
- **Credits:** show the credit from the TileJSON on every map; it is an ODbL
  condition. MapLibre shows it for you when it reads the style.
- **Embed:** any website may frame `/embed/`. In the Embed builder you mark your
  place by tapping the map (or type its latitude and longitude), and it writes
  the snippet.
- **What still needs your site added:** building new areas on demand (a site not
  on the list gets an empty tile outside the stored coverage), governed by
  `ALLOWED_ORIGINS`. To ask, open an issue in this repository.
- **For AI agents:** [`/llms.txt`](https://maps.nyuchi.com/llms.txt) says the same
  in a few lines.

`/` is the developer dashboard, built with Astro from [`site/`](site/) on the
Mzizi Dashboard Standard (`@bundu/ui`); `public/` is generated from it (see
Development) and committed. Pages: Overview, Explorer (the live map, the page
this section used to describe), Embed builder, Endpoints, Docs and Status. Keys
and usage are not built here: they live in the Nyuchi Console. The map pages are
not framed (`frame-ancestors 'none'`); `/embed/` is the one page other sites may
frame, and any site may (`frame-ancestors *`).

## Routes

These are the routes the first slice serves today. The contract that will replace the tile routes, written from OGC API - Tiles (decided, not built), is [docs/tile-contract.md](docs/tile-contract.md).

| Route                                                                         | What it serves                                                               |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `GET /`, `/explorer/`, `/endpoints/`, `/embed-builder/`, `/docs/`, `/status/` | The dashboard pages (HTML), with `/assets/*`, `/favicon*.png`, `/robots.txt` |
| `GET /llms.txt`                                                               | How to use the API, in plain text for AI agents and people                   |
| `GET /embed/`                                                                 | The embeddable map, which any site may frame                                 |
| `GET /health`                                                                 | Liveness, answered at the edge                                               |
| `GET /openapi.json`                                                           | The OpenAPI 3.1 contract ([`openapi/`](openapi/))                            |
| `GET /coverage.json`                                                          | What is stored in full and the date of its data, for the Coverage card       |
| `GET /v1/tiles.json`                                                          | TileJSON 3.0.0 for the archive, with the credits                             |
| `GET /v1/tiles/{z}/{x}/{y}.mvt`                                               | One tile (the extension follows the archive's tile type)                     |
| `GET /v1/sources/{id}/tiles.json`, `.../tiles/{z}/{x}/{y}.{ext}`              | The other tile sources: `satellite` (WebP pictures), `terrain` (elevation)   |
| `GET /v1/styles/{light,dark,satellite,terrain}.json`                          | MapLibre styles that reference only our tiles, fonts, icons                  |
| `GET /v1/fonts/{stack}/{range}.pbf`                                           | Glyph PBFs from the bucket                                                   |
| `GET /v1/sprites/{name}[@2x].{json,png}`                                      | Sprite index and sheets from the bucket                                      |

Behaviour worth knowing:

- Tiles are passed through still compressed (`Content-Encoding: gzip`, with
  `encodeBody: "manual"` so the runtime does not gzip them again), with a long
  edge cache (`s-maxage` 30 days), an `ETag` and `304` on `If-None-Match`.
  `/v1/tiles.json` is TileJSON 3.0.0 including `vector_layers` from the archive.
- A tile the archive does not hold, inside its zoom range, is `204`. Outside the
  zoom range, an unknown style, font, sprite or object is `404`. Bad
  coordinates or names are `400` and never reach R2.
- Every path piece is validated against a strict pattern before it can form an
  R2 key, so there is no path traversal.
- Per-IP rate limit on `/v1` through the `RATE_LIMITER` binding (10,000 a minute;
  it fails open). Tiles count only when they miss the edge cache, and a request
  with no `CF-Connecting-IP` is not limited. `429` carries `Retry-After`.
- CORS is open: every `/v1` route and `/health` answers any browser origin with
  `Access-Control-Allow-Origin: *` (read-only, no credentials, never `Vary: Origin`),
  so a new app needs no change here. `?lang=sn` on a style picks the label language.

Use it from MapLibre by style URL:

```ts
new maplibregl.Map({
  container: "map",
  style: "https://maps.nyuchi.com/v1/styles/light.json",
});
```

The credits come from the TileJSON that the style points at, so the attribution
control shows them once. Never write them by hand: they live in
[`src/credits.ts`](src/credits.ts) only.

Keys for outside developers and enterprise customers will follow the Nyuchi
model (`nyk_` / `nys_`, verified through `api.nyuchi.com`). That is not built in
this first slice; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Configuration

| Name                | Kind    | What it is                                                                                                                                                               |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MAPS_BUCKET`       | binding | The R2 bucket `nyuchi-maps` (tiles, fonts and sprites)                                                                                                                   |
| `ASSETS`            | binding | Static assets (`public/`: the map page, MapLibre, bundles)                                                                                                               |
| `RATE_LIMITER`      | binding | Workers rate limiting, 10,000 requests a minute per client IP                                                                                                            |
| `PUBLIC_BASE_URL`   | var     | Public origin for URLs in TileJSON and styles; `https://maps.nyuchi.com`                                                                                                 |
| `ALLOWED_ORIGINS`   | var     | Comma-separated origins that may record region demand (not CORS, which is open, and not the embed, which any site may frame); `https://*.example.com` matches subdomains |
| `TILES_VERSION`     | var     | Part of the edge cache key when there is no pointer; bump and deploy when that archive is replaced                                                                       |
| `TILES_KEY`         | var     | Object key of the archive when there is no pointer, `tiles/nyuchi-maps.pmtiles`                                                                                          |
| `TILES_POINTER_KEY` | var     | Optional. The live-archive pointer the tiles Workflow writes, default `tiles/current.json`; it names the archive and its cache version and wins over the two vars above  |
| `TILES_WORKFLOW`    | binding | The Workflow `nyuchi-maps-tiles`: the weekly OpenStreetMap refresh and on-demand region builds ([docs/tiles-refresh.md](docs/tiles-refresh.md))                          |

Origin authentication for `/v1` (off by default and `log` in production, so it
never rejects a request; see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#origin-authentication)):

| Name                         | Kind   | What it is                                                                                             |
| ---------------------------- | ------ | ------------------------------------------------------------------------------------------------------ |
| `ORIGIN_AUTH`                | var    | `off` (default), `log` (verify and count, never reject) or `enforce` (`401` without a valid signature) |
| `ORIGIN_AUTH_KEYS`           | secret | Verification keys, `kid:secret,kid:secret`; set with `wrangler secret put`, never in the file          |
| `ORIGIN_AUTH_WINDOW_SECONDS` | var    | Optional. Credential lifetime and allowed clock skew, 5 to 300, default 60                             |

On-demand regions (off unless `ONDEMAND_REGIONS` is `on`, which it is in
production; see
[docs/ondemand-regions.md](docs/ondemand-regions.md)):

| Name                                                                                                                                               | Kind    | What it is                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------ |
| `DEMAND`                                                                                                                                           | binding | Durable Object (SQLite) `DemandLedger`: demand, caps, the builder's work queue |
| `ONDEMAND_REGIONS`                                                                                                                                 | var     | `on` enables regions; unset or anything else leaves the Worker as it was       |
| `BUILDER_TOKEN`                                                                                                                                    | secret  | Bearer token of the region builder; unset disables `/internal/v1/regions`      |
| `MANIFEST_KEY`, `MANIFEST_TTL_SECONDS`                                                                                                             | var     | Manifest object (`tiles/regions.json`) and its in-memory lifetime (60)         |
| `FALLBACK_MODE`, `UPSTREAM_ALLOWED_HOST`, `UPSTREAM_TILES_PER_DAY`, `FALLBACK_TIMEOUT_MS`                                                          | var     | Optional single-tile read from the planet build; default is a short `204`      |
| `DEMAND_MIN_TILES`, `DEMAND_IP_CELLS_PER_DAY`, `DEMAND_IP_HITS_PER_DAY`, `DEMAND_NEW_CELLS_PER_DAY`, `DEMAND_MAX_PENDING`, `DEMAND_REQUIRE_ORIGIN` | var     | Abuse caps (defaults in the design doc)                                        |

The secrets are `ORIGIN_AUTH_KEYS` (only once `ORIGIN_AUTH` is `log` or
`enforce`) and `BUILDER_TOKEN` (only once regions are enabled).
`workers_dev` and preview URLs are off, the `maps.nyuchi.com`
custom-domain route is on and observability is on. `ALLOWED_ORIGINS` in `wrangler.jsonc` is the
production list for region demand only; for `wrangler dev` copy `.dev.vars.example` to `.dev.vars`
to add `http://localhost:3000`. Nothing in this repo creates a bucket, a DNS record or a deployment.

Bucket layout:

```text
tiles/nyuchi-maps.pmtiles
tiles/regions.json                    on-demand regions: the manifest (written by the ledger)
tiles/regions/{cell}-{build}.pmtiles  on-demand regions: one archive per z6 cell
fonts/OFL.txt                         copy of licenses/OFL-1.1-Noto-Sans.txt
fonts/{font name}/{range}.pbf         the stacks the styles use:
    Noto Sans Regular, Noto Sans Medium, Noto Sans Italic,
    Noto Sans Devanagari Regular v1
sprites/{light,dark}[@2x].{json,png}
```

To produce the Africa and South East Asia archive see
[`scripts/build-extract.md`](scripts/build-extract.md) (about 7.8 GB at
maximum zoom 14, measured from the real extract).

## Development

```sh
npm ci
npm ci --prefix site   # Astro, for the dashboard only
npm test            # Workers Vitest suite, stubbed R2 and rate limiter
npm run typecheck
npm run build       # check:web, then wrangler deploy --dry-run: deploys nothing
npm run build:web   # regenerate public/ from site/ (Astro) and the pinned maplibre-gl
npm run check:web   # fail if public/ is stale (part of build, so part of CI)
npm run dev         # wrangler dev (needs a local R2 archive)
```

Tests include `test/encoding.test.ts`, which runs the real Worker entry in
workerd. To check double compression by hand against a local archive (put one in
the simulated bucket with
`npx wrangler r2 object put nyuchi-maps/tiles/nyuchi-maps.pmtiles --file x.pmtiles --local`):

```sh
npx wrangler dev
curl -s -H 'Accept-Encoding: gzip' --raw http://localhost:8787/v1/tiles/0/0/0.mvt -o t.gz
gzip -t t.gz                      # exits 0: gzip exactly once
gzip -dc t.gz | gzip -t           # must FAIL ("not in gzip format"): the tile is not gzipped twice
```

For `wrangler dev`, set `PUBLIC_BASE_URL=http://localhost:8787` (see
`.dev.vars.example`): the style URLs are built from it and the page's CSP only
allows its own origin. `/` then shows the map once the bucket holds an archive,
sprites and fonts.

Tests run inside workerd with
[`@cloudflare/vitest-pool-workers`](https://developers.cloudflare.com/workers/testing/vitest-integration/).
They build small PMTiles v3 archives in memory, so they cover the real
directory format without any map data. `.npmrc` sets `legacy-peer-deps`.

## CI and releases

- `ci.yml`: tests, typecheck and a build dry run (which also checks that the
  committed `public/` matches `web/` and the pinned MapLibre). Actions are pinned to commit
  SHAs.
- `lint.yml`: the org lint gate (actionlint, JSON validity, prettier,
  markdownlint, yamllint), the identical caller from `nyuchi/.github`.
- `staging-version.yml`: tags each merge to `staging` as the next patch. Inert
  until a `staging` branch exists.

`main` requires a pull request (squash or rebase, linear history, resolved
threads) and the five lint checks. Releases follow the same convention as
`mukoko-api`: `staging` into `main` by squash-merge.

## Licences

- **Code** (the Worker, tests, scripts): Apache-2.0, see [LICENSE](LICENSE).
- **Map data**: the underlying data is OpenStreetMap, under the Open Database
  Licence (ODbL) 1.0. We treat the tile files and the maps rendered from them as
  a Produced Work: credit **"© OpenStreetMap contributors"** wherever a map is
  shown (the TileJSON carries it). Protomaps' own downloads name only that
  attribution. Confirm the classification of the tile archive itself with
  counsel before publishing it for download.
- **Satellite and terrain**: ESA WorldCover Sentinel-2 composites (CC BY 4.0)
  and Copernicus DEM GLO-30 (free licence with a set notice). Each source's
  TileJSON carries the credit to show; see [NOTICE](NOTICE).
- **Third-party styles, fonts and sprites** keep their upstream licences, listed
  in [NOTICE](NOTICE).

This is not legal advice. Confirm anything contractual with the Bundu
Foundation's counsel.
