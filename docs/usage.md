# Usage counting

The Worker counts every request by the app that made it, so daily use per app
can be read back. The goal is a growth number: how many outside apps use the
map API, and how much, day by day, without the owner's own region builder
drowning it out.

## What is written

`src/usage.ts` writes one data point per request to the Workers Analytics
Engine dataset `nyuchi_maps_usage` (binding `USAGE` in `wrangler.jsonc`).
The dataset is created by the first write; nothing has to be provisioned.

| Field     | Holds                                                                                                                        |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `index1`  | the app name (the sampling key)                                                                                              |
| `blob1`   | the app name                                                                                                                 |
| `blob2`   | how it was recognised (the "kind", below)                                                                                    |
| `blob3`   | route group: `tiles`, `tilejson`, `styles`, `fonts`, `sprites`, `v1-other`, `internal`, `health`, `openapi`, `embed`, `page` |
| `blob4`   | status class: `2xx`, `3xx`, `4xx`, `5xx`                                                                                     |
| `double1` | always `1`                                                                                                                   |

Nothing personal is written: no IP address, no URL, path or query string, no
User-Agent and no cookie. OPTIONS preflights are not counted. With no `USAGE`
binding, or if the write fails, the request is served exactly as before.

## How a caller is named

Checked in this order; the first match wins.

| Kind              | App name                         | When                                                                      |
| ----------------- | -------------------------------- | ------------------------------------------------------------------------- |
| `builder`         | `region-builder`                 | any `/internal/` request (only the region builder calls these)            |
| `header`          | the header's value, lower case   | the request sends `X-Nyuchi-App: <name>` (letters, digits, `.`, `_`, `-`) |
| `servers-api`     | `servers-api`                    | the request carries the Servers API's `X-Nyuchi-Origin` credential        |
| `site`            | host of `Origin`, else `Referer` | a web page; `www.` is dropped; localhost and raw IP hosts become `local`  |
| `crawler`         | `crawler`                        | a search or link-preview robot, by User-Agent (the string is not kept)    |
| `service-binding` | `service-binding`                | no `CF-Connecting-IP`: another Worker calling through a service binding   |
| `direct`          | `direct`                         | anything else (scripts, mobile apps that send no Origin)                  |

Server-side callers should send `X-Nyuchi-App` (for example
`X-Nyuchi-App: economy-dashboard`) so they are counted under their own name
rather than as `service-binding` or `direct`. Browsers do not need it: the
page's host is used. The header is a label, not a credential: anyone can send
any name, so the counts are for growth, not for billing.

## Reading the numbers

The counts are not served by the Worker, because they name the calling apps.
Read them with an account API token that has "Account Analytics: Read":

```sh
CLOUDFLARE_ACCOUNT_ID=<account id> CLOUDFLARE_API_TOKEN=<token> \
  node scripts/usage-report.mjs --days 30
```

By default the report counts `/v1` API use only and leaves out the region
builder. `--include-builder` adds it, `--all-routes` adds the map page, health
checks and the rest, and `--json` prints the rows.

The same query by hand, against the Analytics Engine SQL API:

```sql
SELECT
  formatDateTime(toStartOfDay(timestamp), '%Y-%m-%d') AS day,
  blob1 AS app,
  blob2 AS kind,
  SUM(_sample_interval) AS requests
FROM nyuchi_maps_usage
WHERE timestamp > NOW() - INTERVAL '30' DAY
  AND blob2 != 'builder'
  AND blob3 IN ('tiles', 'tilejson', 'styles', 'fonts', 'sprites', 'v1-other')
GROUP BY day, app, kind
ORDER BY day ASC, requests DESC
```

Analytics Engine samples at high volume, so counts are `SUM(_sample_interval)`,
an estimate, not `count()`. Days are UTC. Data is kept for three months; export
it if a longer history is needed.

## The Rust Worker

`rust/` (`nyuchi-maps-rs`) does not count usage yet. Counting changes no
route, header or status, so parity holds, but the Rust Worker needs the same
data point before it takes the `maps.nyuchi.com` route, or the counts stop.
