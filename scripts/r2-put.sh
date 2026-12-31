#!/usr/bin/env bash
# Puts one new file in an R2 bucket, in parts, and never replaces an object.
#
#   scripts/r2-put.sh --check <bucket> <key>   the name is free and we can write
#   scripts/r2-put.sh <file> <bucket> <key>
#
# wrangler stops at 300 MiB for one object, so this uses R2's S3 address. The
# S3 keys are the API token's own: the id is the token's id, the secret is the
# SHA-256 of the token (developers.cloudflare.com/r2/api/tokens/). Needs
# CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, curl, jq and the AWS CLI.
set -euo pipefail

[ $# -eq 3 ] || { sed -n '2,6p' "$0" >&2; exit 2; }
file=$1 bucket=$2 key=$3
: "${CLOUDFLARE_API_TOKEN:?is not set}" "${CLOUDFLARE_ACCOUNT_ID:?is not set}"

api=https://api.cloudflare.com/client/v4
id=
for path in "accounts/${CLOUDFLARE_ACCOUNT_ID}/tokens/verify" user/tokens/verify; do
  # The header goes in by a file descriptor, so the token is in no process list.
  id=$(curl --silent --max-time 30 \
    --header @<(printf 'Authorization: Bearer %s' "$CLOUDFLARE_API_TOKEN") \
    "${api}/${path}" | jq -r 'select(.success) | .result.id // empty' || true)
  [ -n "$id" ] && break
done
[ -n "$id" ] || { echo "::error::Cloudflare does not accept the API token" >&2; exit 1; }

AWS_ACCESS_KEY_ID=$id
AWS_SECRET_ACCESS_KEY=$(printf '%s' "$CLOUDFLARE_API_TOKEN" | sha256sum | cut -d' ' -f1)
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION=auto
export AWS_ENDPOINT_URL="https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com"
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
[ -z "${GITHUB_ACTIONS:-}" ] || echo "::add-mask::${AWS_SECRET_ACCESS_KEY}"

# A listing answers "no such object" and "no access" differently; head-object
# can give the same answer to both.
held=$(aws s3api list-objects-v2 --bucket "$bucket" --prefix "$key" \
  --query "length(Contents[?Key=='${key}'] || \`[]\`)" --output text)
[ "$held" = 0 ] || { echo "::error::${key} exists already: use a new version" >&2; exit 1; }

if [ "$file" = --check ]; then
  # Starting an upload and dropping it proves write access and leaves nothing.
  upload=$(aws s3api create-multipart-upload --bucket "$bucket" --key "$key" \
    --query UploadId --output text)
  aws s3api abort-multipart-upload --bucket "$bucket" --key "$key" --upload-id "$upload"
  echo "${key} is free and this token can write to ${bucket}"
  exit 0
fi

aws configure set default.s3.multipart_chunksize 64MB
aws s3 cp "$file" "s3://${bucket}/${key}" --no-progress \
  --content-type application/vnd.pmtiles
stored=$(aws s3api head-object --bucket "$bucket" --key "$key" --query ContentLength --output text)
[ "$stored" = "$(stat -c %s "$file")" ] || { echo "::error::${key} is ${stored} bytes, not the whole file" >&2; exit 1; }
echo "Stored ${key}, ${stored} bytes"
