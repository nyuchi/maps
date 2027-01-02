# The Rust origin

`rust/` is the Rust port of this Worker (workers-rs), part of the Rust
data-processing port (bundu-standards `standards/rust-data-processing`,
inventory row 10). It implements the SAME API contract as the TypeScript
Worker in `src/` (`openapi/openapi.yaml`, `docs/tile-contract.md`), and is
deployed ALONGSIDE it as the Worker `nyuchi-maps-rs`. The TypeScript Worker is
untouched and stays the default until the flip below; it is not deleted by this
work.

```text
rust/crates/maps-core    pure logic, tested natively: validation, PMTiles reader,
                         TileJSON, styles, CORS, origin auth, manifest, demand ledger
rust/crates/maps-worker  the Worker: routes, R2, Cache API, Durable Object, assets
```

## What is the same, and how that is proved

| Part                        | How parity is proved                                                                                                                                                                                                                                                                               |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Styles                      | Templates generated from `@protomaps/basemaps` by `scripts/gen-rust-golden.mjs`, which proves byte equality for every 2 and 3 letter language code and both styles (36,504 outputs).                                                                                                               |
| `/openapi.json`             | Generated from `openapi/openapi.yaml`; CI fails when stale.                                                                                                                                                                                                                                        |
| PMTiles, TileJSON, tiles    | Archives written by an independent JavaScript writer (`scripts/parity/fixtures.mjs`, with leaf directories and gzip) and read by both Workers.                                                                                                                                                     |
| Origin auth                 | The published known answer and the Servers API's signing vectors (`rust/crates/maps-core/tests/fixtures/maps_origin_vectors.json`).                                                                                                                                                                |
| Demand ledger               | The SQL is the TypeScript ledger's; the scenarios of `test/regions.test.ts` run against a real in-memory SQLite.                                                                                                                                                                                   |
| Everything a client can see | `scripts/parity/run.sh`: both Workers in workerd over the same R2 fixtures, a corpus of every route, validation branch, status, CORS case, conditional request and the region builder protocol; status, contract headers and body bytes must be identical. CI runs it in `log` and `enforce` mode. |
| Production                  | `scripts/parity/parity.mjs --a https://maps.nyuchi.com --b <rs url>` replays the corpus (and a sample of real tile URLs) against the live TypeScript Worker and the deployed Rust Worker.                                                                                                          |

Known, deliberate differences: `/ready` is new (a readiness probe that checks
the archive is reachable); a missing required binding or an unusable `TILES_KEY`
makes every request answer `500 misconfigured` and logs what is missing, instead
of failing inside a handler.

## Build and test

```sh
cd rust
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --locked
cargo deny --locked check && cargo audit
cd crates/maps-worker && worker-build --release   # build/worker/shim.mjs
cd ../../.. && scripts/parity/run.sh log          # and: enforce
node scripts/gen-rust-golden.mjs --check --all
```

TLS is the platform's: a Worker makes no TLS handshake of its own (Cloudflare
terminates TLS 1.3 for the hostname, with post-quantum hybrid key agreement), so
there is no rustls or provider choice in this crate; the origin it calls (the
optional planet build) is reached with the platform `fetch`.

## Configuration

The same variables as the TypeScript Worker (see `wrangler.jsonc` and
`src/types.ts`). Secrets: `ORIGIN_AUTH_KEYS`, `BUILDER_TOKEN` (Worker secrets,
never files). Required bindings, checked at startup: `MAPS_BUCKET`, `ASSETS`.

## The demand ledger and the region builder

The ledger (a SQLite Durable Object) holds production state and the builder
holds its bearer token, so neither moves when the hostname does. The deployed
configuration (`rust/crates/maps-worker/wrangler.jsonc`, `LEDGER_BACKEND=legacy`)
therefore:

- records demand in the TypeScript Worker's Durable Object by RPC (a cross-script
  binding to `nyuchi-maps`), so there is one ledger;
- passes `/internal/v1/regions/*` unchanged to the TypeScript Worker through the
  `LEGACY` service binding (it checks the token and is the only writer of the
  manifest).

The Rust ledger (`LEDGER_BACKEND=local`, `wrangler.local.jsonc`) is complete and is
what the parity run exercises; moving the ledger to it later needs the builder's
token and a plan for the pending cells (a separate, owner-approved step). It has
no counterpart of the TypeScript ledger's refresh of stored regions, which only
the tiles Workflow calls; the Workflow moves together with the ledger or not at
all.

## Rollout and rollback

1. Deploy `nyuchi-maps-rs` (workflow `rust-deploy.yml`, manual, from `main`). It
   has its own workers.dev URL and reads the production bucket. It writes
   nothing there: the manifest is written only by the TypeScript Worker's ledger.
2. Replay against both: `node scripts/parity/parity.mjs --prod --a https://maps.nyuchi.com --b https://<rs url>`.
   `--prod` sends no allowed `Origin`, so no demand is recorded in the live ledger.
   Zero differences.
3. Flip `maps.nyuchi.com` to the Rust Worker: `scripts/parity/flip.sh rs`; watch
   for 15 minutes (`/health`, tile statuses, the ratio of 200/204/5xx).
4. Rollback, one command: `scripts/parity/flip.sh ts`. It is instant and deletes
   nothing.

`deploy.yml` re-attaches `maps.nyuchi.com` to the TypeScript Worker on every push
to `main` (its `routes` entry), which would silently undo the flip: once the flip
is accepted, a follow-up change drops `routes` from the TypeScript
`wrangler.jsonc` and adds it to the Rust one. Until then, do not merge to `main`
while flipped.

The old Worker, its Durable Object and the bucket are not deleted by any step;
removing the TypeScript implementation needs the owner's word.
