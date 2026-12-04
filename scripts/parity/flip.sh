#!/usr/bin/env bash
# Move the maps.nyuchi.com custom domain between the two Workers. One command
# each way; both are instant and neither deletes anything.
#
#   scripts/parity/flip.sh rs   # serve maps.nyuchi.com from nyuchi-maps-rs (Rust)
#   scripts/parity/flip.sh ts   # ROLLBACK: serve it from nyuchi-maps (TypeScript)
#   scripts/parity/flip.sh show # who serves it now
#
# Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers Scripts: Edit,
# Zone: Read) in the environment. Neither value is printed.
set -euo pipefail
HOST="${MAPS_HOST:-maps.nyuchi.com}"
ZONE_NAME="${MAPS_ZONE:-nyuchi.com}"
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
API="https://api.cloudflare.com/client/v4"
call() { curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" "$@"; }

show() {
  call "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/domains?hostname=$HOST" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).result||[];console.log(r.length?r.map(d=>`${d.hostname} -> ${d.service} (${d.environment})`).join("\n"):"not attached")})'
}

case "${1:-}" in
  rs) SERVICE="nyuchi-maps-rs" ;;
  ts) SERVICE="nyuchi-maps" ;;
  show) show; exit 0 ;;
  *) echo "usage: $0 rs|ts|show" >&2; exit 2 ;;
esac

ZONE_ID="$(call "$API/zones?name=$ZONE_NAME" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result[0].id))')"
echo "before:"; show
call -X PUT "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/domains" \
  --data "{\"hostname\":\"$HOST\",\"service\":\"$SERVICE\",\"environment\":\"production\",\"zone_id\":\"$ZONE_ID\"}" >/dev/null
echo "after:"; show
code="$(curl -s -o /dev/null -w '%{http_code}' "https://$HOST/health")"
echo "https://$HOST/health -> $code"
[ "$code" = "200" ]
