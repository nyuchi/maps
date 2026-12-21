# The region-build allow-list

Region builds (on-demand areas outside the stored coverage, see
[ondemand-regions.md](ondemand-regions.md)) can be asked for only by Nyuchi's
own sites, its partners' and its projects'. That list lives in Cloudflare KV,
so a site can be added or removed without a deploy. Everything else on the
service is open: CORS on `/v1` and framing `/embed/` need no listing.

- **Namespace:** `nyuchi-maps-allowlist` (id `5b055e6e2f564c7d9667fd49f39bc07f`)
  in the Nyuchi Web Services account, bound as `ALLOWLIST` in `wrangler.jsonc`
  (both Workers).
- **Key:** `origins`. Other keys in the namespace are free for later uses, such
  as developer keys.
- **Fallback:** the `ALLOWED_ORIGINS` var in `wrangler.jsonc`, used when the
  binding is missing, the key is empty or unreadable, or KV fails. Keep it in
  step with the KV list.
- **Code:** `src/allowlist.ts` (TypeScript Worker) and
  `rust/crates/maps-core/src/allowlist.rs` (Rust Worker).

## The document

```json
{
  "version": 1,
  "updated": "2026-12-20",
  "origins": [
    {
      "origin": "https://kweli.mukoko.com",
      "type": "internal",
      "note": "Mukoko Kweli"
    }
  ]
}
```

- `origin`: scheme, host and optional port, no path or trailing slash.
  `https://*.example.com` matches any subdomain (never the apex).
- `type`: `internal` (Nyuchi's own), `partner` or `project`. An entry with any
  other type is ignored.
- `note`: who it is, for people reading the list.

## Seeded on 20 December 2026

| Origin                               | Type     | Note                        |
| ------------------------------------ | -------- | --------------------------- |
| `https://weather.mukoko.com`         | internal | Mukoko Weather              |
| `https://weatherstations.nyuchi.com` | internal | StationKit console          |
| `https://kweli.mukoko.com`           | internal | Mukoko Kweli                |
| `https://travel-info.co.zw`          | project  | Zimbabwe Travel Information |
| `https://www.travel-info.co.zw`      | project  | Zimbabwe Travel Information |
| `https://iconic-expeditions.com`     | partner  | Iconic Expeditions          |
| `https://www.iconic-expeditions.com` | partner  | Iconic Expeditions          |

## Add or remove a site

```sh
npx wrangler kv key get origins --namespace-id 5b055e6e2f564c7d9667fd49f39bc07f --remote > allowlist.json
# edit allowlist.json: add or remove an entry, update "updated"
npx wrangler kv key put origins --path allowlist.json --namespace-id 5b055e6e2f564c7d9667fd49f39bc07f --remote
```

A change reaches every Worker isolate within about ten minutes: each isolate
keeps the list for five minutes, and KV's edge cache holds a read for five.
A document that does not parse, or has no valid entry, is ignored and the
Workers use `ALLOWED_ORIGINS`.
