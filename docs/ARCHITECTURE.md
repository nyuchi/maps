# Architecture

Nyuchi Maps is platform infrastructure. One public Worker, one private Worker
that reads the bucket for it, one R2 bucket, no tile server and no database.

```text
browser / app            Cloudflare edge Worker (Hono)                   R2 (one bucket)
MapLibre ──GET──► CORS (open: Access-Control-Allow-Origin: *)
                  ├─ /v1 non-tile routes: rate limit, validate, serve ──► fonts/…  sprites/…
                  └─ /v1 tiles: validate ─► Cache API (key: path + TILES_VERSION)
                                              hit ─► respond (no limiter, no R2)
                                              miss ─► rate limit ─► storage Worker (shared cache, beside R2) ──► tiles/nyuchi-maps.pmtiles
                                                                └─ no answer ─► pmtiles reader ──range──► the same archive
```

## Request path

1. **CORS** (`src/cors.ts`): open. Every public route is read-only and
   credential-free, so any browser origin gets `Access-Control-Allow-Origin: *`
   and a preflight is `204`. The answer does not depend on the `Origin`, so
   there is no `Vary: Origin` and one cached copy serves every site. The
   builder's `/internal` routes get no CORS headers. `ALLOWED_ORIGINS` (an
   exact or `https://*.host` list) is no longer CORS and no longer gates the
   embed: it decides who may record region demand, and nothing else.
2. **Rate limit** (`src/ratelimit.ts`), keyed by `CF-Connecting-IP`
   (its /64 network for IPv6, `src/clientkey.ts`), 10,000 a minute. It fails open so a limiter fault cannot take the map down. TileJSON
   and styles are limited up front; tiles, glyphs and sprites only on an
   edge-cache miss, so cache hits (and many users behind one carrier-grade NAT
   address) do not spend the budget. A request with no `CF-Connecting-IP` (never behind
   Cloudflare) is not limited, rather than sharing one bucket. A request with
   a verified `X-Nyuchi-Origin` signature (origin auth in `log` or `enforce`
   mode, below) is not limited either: server-side callers share egress
   addresses, so our own apps would otherwise spend one address's budget
   together. It is still counted. The namespace id
   is 7402; 1001 is the Mukoko API's IP limiter and ids are unique per account.
3. **Validation** (`src/validate.ts`): every path piece is matched against a
   strict pattern first (digits without leading zeros, `[a-z][a-z0-9-]*` names,
   a bounded font alphabet). Only validated values ever form an R2 key, so there
   is no path traversal.
4. **Tiles** (`src/archive.ts`): the `pmtiles` library reads the v3 header and
   directories through an R2 `Source`; every read is an R2 range read, so the
   archive is never downloaded whole. The header and directories are cached per
   isolate in a `ResolvedValueCache` (keyed by the archive ETag): it stores only
   values that resolved, so a missing archive or a transient R2 error is never
   cached (the next request retries; `SharedPromiseCache` would keep the
   rejection and poison the isolate, and cannot share promises across Workers
   requests anyway). A replaced archive surfaces as an ETag mismatch, which the
   library retries. A matching `If-None-Match` is answered from the cached
   header, before the directory or the tile is read.
   Behind the isolate's memory sits the data centre's own cache
   (`src/edgecache.ts`): the header, the directories and the metadata block are
   kept there too, so only the first request in a data centre reads them from
   R2. The bucket is in Western Europe and these reads run one after the other,
   so far from it they cost more than the tile itself. Directories are keyed by
   the archive ETag. The header is keyed by `TILES_VERSION` and, on an ETag
   mismatch, read from R2 and replaced.
5. **Response**: tile bytes are passed through still compressed with
   `Content-Encoding: gzip` **and `encodeBody: "manual"`** (`responseInit` in
   `src/http.ts`): the runtime's default is to compress such a body again, which
   clients cannot parse. Every place that builds or rebuilds a tile response
   uses it: the origin response, the CORS rebuild, the cache-hit path, and the
   copy written to the Cache API (a `res.clone()` would lose the flag).
   `test/encoding.test.ts` runs the real Worker entry to prove a single gzip
   layer. A strong `ETag` (`"<archive etag>:<z>/<x>/<y>"`),
   `Cache-Control: public, max-age=86400, s-maxage=2592000,
stale-while-revalidate=86400`, and `304` on `If-None-Match`. Successful
   tiles are also stored in the Cache API under a key of origin + path +
   the archive version only: the pointer's `version`, or `TILES_VERSION` when
   there is no pointer (a query string cannot bypass it; a new version retires
   every tile of a replaced archive). CORS headers are applied after the
   cache so one cached object serves every allowed origin.

Status codes: a tile absent from the archive but inside its zoom range is `204`
(cached for an hour); outside the zoom range, or a wrong extension, `404`
(cached for minutes; error responses keep a Cache-Control the handler set and
default to `no-store`); bad coordinates `400`; archive missing from the bucket
`503 archive_unavailable` (`no-store`); storage slow or failing
`503 archive_unavailable` with `Retry-After` (see Resilience below).

## Storage

The bucket is in Western Europe. A visitor in Harare or Singapore should not pay
for that more than once, so a second Worker, `nyuchi-maps-storage`
(`src/storage/worker.ts`, `wrangler.storage.jsonc`), reads it for the public one.
It has no public address: only the `STORAGE` service binding reaches it.

- **Shared cache.** Workers Cache sits in front of it: the caller's data centre,
  then an upper tier its whole region shares (one
  per part of the world, not one for all). The Cache API the public Worker
  uses is per data centre, so without this a tile read for Johannesburg did
  nothing for Harare.
- **Placement.** On a miss it runs in the Netherlands, beside the bucket. The
  header, directory and tile reads are then local, and the caller waits for the
  way there and back (by the upper tier) instead of a trip per read. Placement works on a Worker's default entrypoint only, which is why this
  is a second Worker and not a second entrypoint of the first.
- **Counting and limits stay where they were.** Every request still runs the
  public Worker, which counts it (`src/usage.ts`) and spends rate limit on a
  miss of its own data centre's cache, before it asks the storage Worker. The
  storage Worker counts nothing, so preloading never shows up as use.
- **Never a dependency.** If it is missing, slow (`STORAGE_TIMEOUT_MS`, 2500),
  failing, or its `storage` breaker is open, the public Worker reads R2 itself,
  as it did before (`src/storage/client.ts`).

**Keys and tags.** The path and query are the cache key, built in one place
(`src/storage/protocol.ts`). A tile's key names the archive's object key and its
R2 ETag, so a new archive gets new keys and an old entry can be unused but never
wrong. The one read that cannot name the ETag, the header, names `TILES_VERSION`
instead. Everything cut from an archive carries the tag `archive-<etag>`, which
`ctx.cache.purge({ tags })` accepts from inside the storage Worker. The cache is
shared across versions of the Worker (`cross_version_cache`), so a deploy does
not empty it; a change to what it answers for the same key needs a purge.

**Starting cold** (`src/start.ts`). The first request in a data centre needs the
live-archive pointer, then that archive's header, then its metadata or the
regions manifest. Each names the next, so from far away they cost a full trip
each. `GET /start` reads all of them beside the bucket and answers once, and the
public Worker keeps the parts as if it had read them one by one. When there is
no answer it reads them one by one.

**Preloading** (`src/storage/region.ts`, `wrangler.preload.jsonc`). Every four
hours a small Worker in each of Johannesburg, Cape Town, Frankfurt and Singapore
asks the storage Worker for every tile of the live archive down to zoom 5, the
places people open most down to street level, and Zimbabwe's
other destinations and the region's large cities down to zoom 12 (`src/storage/preload.ts`, `src/storage/places.ts`). What is cached
already costs a lookup and no read.

There is one per place because a call fills the cache of the region it is made
from, and a schedule runs wherever Cloudflare has room. So each schedule only
calls its own Worker, which `placement` runs in the right place. Placement is a
hint: the `maps.preload` log line names the data centre the run was really in,
how many tiles were cached already (`hit`) and how long those took (`hit_ms`).

The weekly refresh asks for the same tiles of the new archive
(`POST /preload?key=`) before it switches the map to it. That run is beside the
bucket, so it fills Western Europe; the other regions follow on their next
schedule.

**Cost.** Each call to the storage Worker is billed as a Worker request, a cache
hit included, but a hit uses no CPU time. Only the public Worker's own misses
reach it. Preloading adds about 400,000 a month for each of the four places, or 600,000 once the archive holds the whole world.

Its `TILES_KEY` and `TILES_VERSION` must match `wrangler.jsonc`: change both files
together. If they differ, preloading fills keys nobody asks for and nothing else
breaks.

## Resilience

The Worker waits on two things it does not own: R2 and the demand ledger
Durable Object. Both sit behind a per-isolate circuit breaker
(`src/breaker.ts`).

- **R2** (`guardedR2`): every R2 call (archive range reads, glyphs, sprites,
  the regions manifest) has a timeout, `R2_TIMEOUT_MS` (5000). A thrown error
  or a timeout counts as a failure; an absent object does not.
  `BREAKER_FAILURES` (5) failures inside `BREAKER_WINDOW_SECONDS` (30) open the
  breaker for `BREAKER_OPEN_SECONDS` (15): calls fail at once, then one trial
  call decides whether it closes. A failure answers
  `503 archive_unavailable` with `Retry-After` (the seconds left open, or 5),
  so map clients back off instead of retrying into the outage. The edge cache
  is checked before R2, so every tile, glyph and sprite already cached keeps
  being served during an outage; the manifest keeps its last good copy.
- **Ledger** (`reportDemand`): demand recording is best effort. While the
  `ledger` breaker is open it is skipped (`maps.demand` outcome
  `breaker_open`), and tiles are answered as before.
- **Alerting**: each breaker change is one log line,
  `{"event":"maps.breaker","breaker":"r2"|"ledger","state":"open"|"closed"}`.
  Alert on `state = open` in Workers Observability.
- **The regions manifest** is held in memory for `MANIFEST_TTL_SECONDS`, then
  taken from the data centre's cache. A copy there that is past the TTL is used
  while a new one is fetched behind it, so a new region shows within about a
  minute of the first request for it. Below zoom 6 it is not read at all.
- **Glyphs and sprites** are stored in the edge cache (key: origin + path)
  like tiles, so a repeat request reads nothing from R2 and spends no rate
  limit.

The builder needs no breaker here: it pulls work from `/internal`, so a builder
that is down or slow only leaves cells queued (the ledger caps the queue).

## On-demand regions

A tile in an area no archive holds yet (z6 to 14) is recorded as demand for its
z6 cell and answered with a short-lived `204`; a service
(`nyuchi/maps-region-builder`) extracts that cell from the Protomaps planet
build, uploads `tiles/regions/<cell>-<build>.pmtiles` and the Worker's ledger
publishes it in `tiles/regions.json`, after which the same URL is a `200`.
Off unless `ONDEMAND_REGIONS=on`. Production traffic never reads the planet
build (optional single-tile fallback excepted). Code is in `src/regions/`;
decisions, protocol, caps and infra list are in
[ondemand-regions.md](ondemand-regions.md).

## The dashboard

`maps.nyuchi.com` is the tile origin plus a static developer dashboard. The
public API is the Nyuchi API (`api.nyuchi.com/v1/maps`, through the Servers API,
which fronts this origin; see docs/console-design.md); this Worker does not
serve a second public API. When the Servers API and its Worker edge call this
origin (over the private path or a service binding), they present the signed
origin credential of the design; nothing in the dashboard changes that, and
the dashboard's own reads of `/v1` are same-origin until the origin is locked.

`/`, `/explorer/`, `/endpoints/`, `/embed-builder/`, `/docs/`, `/status/`,
`/embed/` and `/assets/*`, `/favicon*.png`, `/robots.txt` are served by the same
Worker from static assets (`assets` in `wrangler.jsonc`, binding `ASSETS`,
`run_worker_first: true`), so `/v1` routing, CORS, the limiter and headers are
untouched and the Worker stays small (MapLibre is an asset, not Worker code).
`src/web.ts` adds the headers: a CSP with `self` only (plus `worker-src blob:`,
`img-src data: blob:`, `frame-src 'self'` for the Embed builder's preview, and
the Cloudflare Web Analytics script, which Cloudflare adds to the HTML itself),
`nosniff`, no referrer, `geolocation=(self)`; `public, max-age=60` for HTML and
a year `immutable` for content-hashed or version-named files.

`/embed/` is the one page other sites may frame, and any site may: its CSP is
the dashboard's without `frame-src` and the analytics script, and with
`frame-ancestors *`. The page is a
read-only map with no forms, sign-in or credentials, so there is nothing to
click-jack, and the tiles it loads are the same open `/v1` routes under the
same per-IP rate limit. Its address holds the centre, pins and label, and a
browser would repeat that address in the `Referer` of every tile request, which
the request log keeps. So it sends its origin only (`REFERRER_POLICY`), said in
four places because Cloudflare's "Add security headers" setting overrides the
header on the live site: the header, a meta tag, the early-load links and
MapLibre's `transformRequest`, which also covers its worker. The policy is a constant: nothing in the request
(query, headers, referrer) changes it. The credits
are MapLibre's attribution control reading the TileJSON; no parameter hides it.

`site/` is an Astro 7 project with its own `package.json` and lockfile (the
Worker's install, tests and typecheck do not need it), built on the Mzizi
Dashboard Standard: `@bundu/ui` 1.4.0 pinned exactly, with Mzizi's own icons.
The frame is Mzizi's `AppShell` with its `Header`, `SideNav`, `CommandPalette`
and `BottomNav`, put together in `src/layouts/Shell.astro`; the site restyles
none of it. `src/config.ts` is the one
place that holds `MAPS_API_ENABLED` (flip it when the Nyuchi API serves Maps),
the API base and the Console keys URL. Pages read only this service's own
`/health`, `/coverage.json`, `/v1/tiles.json`, styles, tiles and `/openapi.json`
at run time; no number is invented, and where the figure does not exist yet
(usage) the page says so.

`public/` is generated by `scripts/build-web.mjs`: it runs `astro build` in
`site/`, drops unreferenced files, checks the output has no inline script,
style or handler (the CSP forbids them), vendors the pinned `maplibre-gl` into
`assets/vendor/maplibre-gl/<ver>/` and writes the lot to `public/`, which is
committed. Astro content-hashes every file name. `npm run check:web` (inside
`npm run build`, so in CI and the deploy verify job) rebuilds and fails if
`public/` is stale. The script starts Astro with the runtime it runs under, so
`deno run -A scripts/build-web.mjs` works too; Astro 7.4.13 produces
byte-identical output under Node 24 and Deno 2.9. The Explorer opens on a frame
that shows Africa and South East Asia, the two areas in
`scripts/extract-regions.geojson`; a test keeps the frame inside that file's
bounding box. It sets no `maxBounds`, so a viewer can look anywhere.

A first visit downloads mostly MapLibre, so two things keep it short. The build
writes the large files a second time as `<name>.br`, compressed as hard as Brotli
can, and `siteAsset` (`src/web.ts`) sends that copy to clients that take Brotli:
a fifth smaller than what Cloudflare compresses on the fly. And `/explorer/` and
`/embed/` carry a `Link: rel=preload` header (`mapPreloads`) for the TileJSON and
the style, which would otherwise wait for MapLibre's script. Nothing heavier
belongs there: icons, fonts and the worker script delayed the script itself, and
the map with it.

## Tile sources

A source is one PMTiles archive in the bucket, registered in `src/sources.ts`
(`SOURCES`). There are three. `basemap` is the street map, at the short URLs
(`/v1/tiles.json`, `/v1/tiles/{z}/{x}/{y}.mvt`) and also at
`/v1/sources/basemap/...`. `satellite` (WebP pictures) and `terrain` (elevation,
WebP in Terrarium encoding) are built from open data by hand
([raster-sources.md](raster-sources.md)); they have no pointer object, so the
registry names their archive and its version, and a new build is a new entry
there. Every source but the first is served only at
`/v1/sources/{id}/tiles.json` and `/v1/sources/{id}/tiles/{z}/{x}/{y}.{ext}`
by the same handlers: same validation, caching, ETag, CORS and rate limit.
Each source has its own object key, its own TileJSON (with its own credit ids,
so an overlay shows only the credits that apply to it), and its own header and
directory cache entries.

This is how a Kweli places overlay would arrive later: a second archive
(`tiles/kweli-places.pmtiles`), one entry in `SOURCES`, one var for its key, and
a style layer that adds it as a second vector source. That overlay is not built
here. `createApp(sources)` takes the registry as a parameter, which is how the
tests exercise a source without registering it.

The tile routes and TileJSON described here are the first slice's. The contract
that replaces them (OGC API - Tiles as the canonical description, TileJSON
derived from it, PMTiles as storage only) is
[tile-contract.md](tile-contract.md); nothing in it is built yet.

## Styles, fonts, sprites and credits

- **Styles** (`src/styles.ts`) are generated from `@protomaps/basemaps` layers,
  flavors `light` and `dark`. `satellite` is the picture with thin roads,
  borders and white names from the dark style over it; `terrain` is the light
  style with a `hillshade` layer under the water. Each source carries a `url` to
  our TileJSON and nothing that TileJSON already says; `glyphs` and `sprite` point at our own `/v1/fonts` and
  `/v1/sprites`. No third-party host appears in a style (a test enforces it).
  Each style is built once per (name, base URL, language) and memoised.
  Restyling with Mzizi tokens means replacing the flavor objects, not the
  plumbing.
- **Fonts and sprites** are stored objects in the same bucket, served as is. A
  font stack lists fallbacks; the first one the bucket holds wins.
- **Credits** live in `src/credits.ts` and nowhere else. They reach a map through
  the TileJSON `attribution` (MapLibre shows a source's attribution once);
  `vector_layers` come from the archive's own metadata block; styles
  deliberately add none, so a credit cannot appear twice. A test checks that no
  credit is listed or rendered twice and that styles carry none.

## Configuration, not constants

The host is `PUBLIC_BASE_URL` (`https://maps.nyuchi.com`, owner-confirmed).
TileJSON and style URLs are built from it; if it is unset or invalid the
Worker falls back to the request origin. The page's CSP allows only its own
origin, so locally `PUBLIC_BASE_URL` must be the dev origin. The
`maps.nyuchi.com` custom-domain route is enabled in `wrangler.jsonc` (since
commit `5ef713a`, 28 November 2026), so every deploy of `main` serves the map
page at `/` and the API under `/v1`.

## Origin authentication

`maps.nyuchi.com` is the tile origin behind `api.nyuchi.com` and the Nyuchi
Servers API, and it also serves the public map page. Once every consumer has
moved to the API, `/v1/*` could answer only the Servers API. That is
`ORIGIN_AUTH` (code: `src/originauth.ts`), **off by default**.

Production runs `log` (`wrangler.jsonc`), so nothing is rejected. Since PR #42
the API is open to any website from the browser, and that is how it is
described to developers (`/llms.txt`, the dashboard, the OpenAPI text).
Switching to `enforce` would answer `401` to every one of those sites, so it is
the owner's decision and needs the public copy changed in the same PR:

| `ORIGIN_AUTH`   | Behaviour                                                                                                                                                                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off` (default) | Nothing is checked. Unset, empty and `off` are the same, and the code path is a single early return.                                                                                                                                                                                              |
| `log`           | `/v1` requests are verified, counted in a structured log line (`event: origin_auth`, `result`, `reason`, `route`; never the path, query, address or signature) and served either way. The response carries `X-Origin-Auth: ok`, `missing` or `invalid`, only in this mode.                        |
| `enforce`       | A `/v1` request without a valid credential is a `401` RFC 9457 problem (`application/problem+json`, `no-store`) that does not say which part was wrong. With no keys configured every `/v1` request is refused (fail closed). Any other value of the variable is treated as `enforce` and logged. |

Rollback is the variable. `/health`, `/`, `/assets/*`, `/favicon.svg`,
`/robots.txt`, `/llms.txt`, `/coverage.json` and `/openapi.json` are outside `/v1` and always public; CORS
preflight (`OPTIONS`) is answered before the check and returns no data.

**Order.** The check is middleware on `/v1/*` registered right after CORS, so
it runs before the rate limiter, the edge-cache lookup and every handler. A
tile cached by an authorised request is therefore never served to an
unauthenticated one, and a `401` is `no-store` and never written to the cache.
The cache key is unchanged (origin, path, `TILES_VERSION`): the credential is
not part of it, because the check precedes every read and write. Rejected
requests spend none of the per-IP rate budget. Both are tested.

**The credential** (scheme `v1`, the design doc's proposal with a key id and a
nonce added):

```text
X-Nyuchi-Origin: kid=<key id>,t=<unix seconds>,n=<nonce>,v1=<hex>

v1        = hex(HMAC-SHA256(secret of kid, canonical))
canonical = "nyuchi-origin-v1" LF METHOD LF TARGET LF t LF n LF kid
TARGET    = path and query exactly as sent: /v1/tiles/3/4/5.mvt?x=1
```

`kid` is 1 to 32 of `A-Za-z0-9_-`; `t` is the signer's clock; `n` is 16 to 64
characters of `A-Za-z0-9_-`, fresh for every request attempt. The signature
covers the method and the target, so a captured header cannot be used for
another path, query or method (a `GET` signature does not authorise `HEAD`;
sign each method you send). Test vector (secret `test-secret-0123456789abcdef`):

```text
GET /v1/tiles/3/4/5.mvt?x=1   t=1700000000  n=AAAAAAAAAAAAAAAAAAAAAA  kid=k1
v1=1531768216d79431dc3b6689f96c5699c7188dabb7c8506346845d3af0f23ab6
```

**Keys.** The Worker secret `ORIGIN_AUTH_KEYS` holds `kid:secret` pairs
separated by commas (secrets of at least 16 characters; set with
`wrangler secret put`, never in `wrangler.jsonc`). Any listed key verifies, so
rotation has no gap: add the new pair, switch the signer to the new `kid`,
remove the old pair. The signature is compared in constant time
(`crypto.subtle.verify`), the HMAC is computed even for an unknown `kid`, and
a credential is accepted when `|now - t|` is within `ORIGIN_AUTH_WINDOW_SECONDS`
(60 by default, bounded to 5 to 300).

**Replay, and why it is only best effort.** A Worker is stateless and runs in
many isolates, so a nonce can be remembered only inside one isolate. The
Worker does that (a bounded in-memory table, filled only by correctly signed
requests), which rejects an immediate replay to the same isolate, but a replay
that lands in another isolate or after a restart is accepted. What bounds a
replay for real is the short window plus the signature covering method and
target: a captured header works for one `GET` or `HEAD` of public map data, for
at most the window. Strict one-time nonces would need shared state (a Durable
Object or KV) read on every tile request, which costs more than the exposure it
removes. Because a remembered nonce is rejected, the signer must use a new
nonce on every attempt, retries included.

### Before enforcing

- The rate limiter is keyed by client address. Behind the Servers API every
  request arrives from its few egress addresses; signed requests are already
  exempt from the per-address limit, so this only matters for callers that do
  not sign (design doc, section 12.2).
- Cloudflare zone settings on `nyuchi.com` sit in front of the Worker and can
  refuse a signed request before it arrives: Hotlink Protection answers `403`
  (`error code: 1011`) on `.png` and other image files when the `Referer` is
  another site, and a managed challenge (`cf-mitigated: challenge`) answers
  `HEAD`, `POST`, `OPTIONS` and `GET` without `User-Agent` or `Accept`. The
  Servers API must send `GET`, a `User-Agent`, `Accept` and no `Referer`, and
  must probe `/health` with `GET`, not `HEAD`.

## Access model

- **First-party apps** (Mukoko apps, Nyuchi products): open CORS (any browser
  origin) and the per-IP limit. This is what is built.
- **Outside developers and enterprise**: keys in the Nyuchi model (`nyk_` /
  `nys_`), verified through `api.nyuchi.com`, with per-key limits. Not built in
  this slice; it would add a key check in front of `/v1/*` (header or query key)
  and move the rate-limit key from IP to key id.

## Data and updates

The archive is a Protomaps build (OpenStreetMap, ODbL). The first slice is a
regional extract (see `scripts/build-extract.md`); planet versus regional is the
owner's decision.

Updates are weekly and automatic, and run inside Cloudflare: the Workflow
`nyuchi-maps-tiles` (class `TilesWorkflow`, [`src/refresh/`](../src/refresh/),
details in [`docs/tiles-refresh.md`](tiles-refresh.md)) is part of this Worker
and is scheduled from `wrangler.jsonc`. Every Monday at 03:40 UTC it cuts
Africa and South East Asia, and the whole world at zooms 0 to 5, out of the
newest Protomaps daily build by HTTP range reads, writes the new archive
straight into R2 through the bucket binding
(`tiles/basemap/<build>-<run>.pmtiles`, no API keys), checks it (tile type, gzip, zooms, bounds covering both regions, size against the live archive,
and z0, z8 and z14 tiles in ten cities and a z5 tile outside the regions byte
for byte against the build), and only then rewrites the pointer
`tiles/current.json`
([`src/current.ts`](../src/current.ts)). It then fetches tiles through the
Worker and puts the old pointer back if they do not come from the new archive.
The areas added on demand follow, one at a time, each with its own check and
switch-back. `/coverage.json` ([`src/coverage.ts`](../src/coverage.ts)) says what
is stored and the date of its data; the Overview's Coverage card draws it, on a
picture made by `scripts/gen-coverage-map.mjs`.

```text
tiles/current.json  {"key": "tiles/basemap/20261220-<run>.pmtiles",
                     "version": "b20261220-<run>", "build": "20261220",
                     "previous": {"key": ..., "version": ...}, ...}
```

The Worker reads the pointer once a minute per isolate. Its `key` is the live
archive and its `version` replaces `TILES_VERSION` in the edge cache key, so a
switch retires every cached tile of the old archive with no purge and no
deploy, and a deploy cannot undo it. So that a switch does not leave the map
cold, for three days after it a tile missing under the new version is answered
from the copy cached under the previous one (marked `X-Tile-Cache: previous`)
while the new tile is read and cached in the background. With no pointer, or
before the first good read of one, the Worker uses `TILES_KEY` and
`TILES_VERSION` as before; an unreadable pointer keeps the last good one.
Browsers may keep a tile for up to a day (`max-age`).

The new archive is written the way the serving path reads fastest: clustered
(tiles in id order, repeated tiles stored once), a root directory in the first
16 KiB, and leaf directories of a few thousand entries each, so a tile is at
most one header read, one leaf read and one tile read, and the first two are
cached per isolate.

Rollback is a run of the Workflow with `{"mode": "rollback"}`: it points the
map back at `previous` under a fresh version and holds that build until a newer
one is published. The live and previous archives are always kept; older
refreshed archives are deleted 14 days after they were replaced. The original
`tiles/nyuchi-maps.pmtiles` is never deleted. A failed run logs one
`maps.refresh` line with `result: "failed"` to Workers Observability, and the
Workflow's run history in the dashboard shows which step failed.

The same Workflow builds on-demand regions
([`docs/ondemand-regions.md`](ondemand-regions.md)): when demand queues a cell
it starts a run at once, and a run every 30 minutes picks up anything left.

There is no minutely OSM replication: the source is Protomaps' daily planet
build, so the map is at most about a week behind OpenStreetMap.

## Out of scope

The Tomorrow.io overlay Worker `mukoko-weather-tiles` is a weather product and
stays where it is. Live or daily satellite pictures, and pictures sharper than
10 m, are not provided here.

## Not verified yet

This slice is tested against small in-memory PMTiles v3 archives and a stubbed
R2 binding. It has not been run against real Protomaps data, a real bucket or
the Workers runtime in production: real-archive directory depth, R2 range-read
latency and the rendered styles in MapLibre still need checking once the owner
creates the bucket.
