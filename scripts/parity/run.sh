#!/usr/bin/env bash
# Local parity run: the TypeScript Worker and the Rust Worker, each in its own
# workerd (wrangler dev --local) over its own copy of the same R2 fixtures,
# then the corpus replayed against both.
#
#   scripts/parity/run.sh [log|enforce] [local|legacy]
set -euo pipefail
MODE="${1:-log}"
LEDGER="${2:-local}" # local: own Durable Object; legacy: the TypeScript Worker's, as deployed
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${PARITY_DIR:-$(mktemp -d)}"
mkdir -p "$WORK"
TOKEN="parity-builder-token-0123456789"
KEYS="k1:parity-secret-0123456789abcdef"
cd "$ROOT"

[ -n "${PARITY_NO_BUILD:-}" ] || ( cd rust/crates/maps-worker && worker-build --release >"$WORK/build.log" 2>&1 )

node scripts/parity/fixtures.mjs "$WORK/objects"

put() { # <config> <persist dir>
  local cfg="$1" state="$2"
  ( cd "$WORK/objects" && find . -type f | sed 's|^\./||' | while read -r key; do
      npx --prefix "$ROOT" wrangler r2 object put "nyuchi-maps/$key" --file "$key" --local -c "$cfg" --persist-to "$state" >/dev/null
    done )
}

# REGION_BUILD_ON_DEMAND=off: the TypeScript Worker would otherwise start its
# local tiles Workflow on every queued cell, and that run races the replayed
# builder for the cell (the Rust origin has no Workflow).
VARS=(--var "BUILDER_TOKEN:$TOKEN" --var "ORIGIN_AUTH_KEYS:$KEYS" --var "ORIGIN_AUTH:$MODE" --var "MANIFEST_TTL_SECONDS:0" --var "REGION_BUILD_ON_DEMAND:off")
cleanup() {
  for p in "${PIDS[@]:-}"; do pkill -P "$p" 2>/dev/null || true; kill "$p" 2>/dev/null || true; done
}
trap cleanup EXIT
PIDS=()

if [ "$LEDGER" = legacy ]; then
  # The TypeScript Worker runs as the secondary worker of the Rust one (its
  # Durable Object and builder routes); --var applies to the first config only,
  # so its values come from .dev.vars (git-ignored), removed on exit.
  printf 'BUILDER_TOKEN=%s\nORIGIN_AUTH_KEYS=%s\nORIGIN_AUTH=%s\nMANIFEST_TTL_SECONDS=0\nREGION_BUILD_ON_DEMAND=off\n' "$TOKEN" "$KEYS" "$MODE" >"$ROOT/.dev.vars"
  trap 'cleanup; rm -f "$ROOT/.dev.vars"' EXIT
fi

put "$ROOT/wrangler.jsonc" "$WORK/ts-state"
if [ "$LEDGER" = legacy ]; then
  RS_CONFIG=(-c rust/crates/maps-worker/wrangler.jsonc -c wrangler.jsonc)
else
  RS_CONFIG=(-c rust/crates/maps-worker/wrangler.local.jsonc)
fi
put "$ROOT/wrangler.jsonc" "$WORK/rs-state"

npx wrangler dev -c wrangler.jsonc --local --port 18801 --inspector-port 19231 --persist-to "$WORK/ts-state" "${VARS[@]}" >"$WORK/ts.log" 2>&1 &
PIDS+=($!)
npx wrangler dev "${RS_CONFIG[@]}" --local --port 18802 --inspector-port 19232 --persist-to "$WORK/rs-state" "${VARS[@]}" >"$WORK/rs.log" 2>&1 &
PIDS+=($!)

for port in 18801 18802; do
  for i in $(seq 1 180); do
    curl -fs "http://127.0.0.1:$port/health" >/dev/null 2>&1 && break
    sleep 1
  done
done

node scripts/parity/parity.mjs --a http://127.0.0.1:18801 --b http://127.0.0.1:18802 \
  --auth-keys "$KEYS" --builder-token "$TOKEN" --mode "$MODE" --scenario "${@:3}"
