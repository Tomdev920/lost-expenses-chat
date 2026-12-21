#!/usr/bin/env bash
# Deploy one self-contained HTML file as a Cloudflare Worker that serves it at
# the root, byte for byte.
#
#   ./deploy-html-worker.sh <file.html> [worker-name]
#
# Needs the Cloudflare token file at $CF_TOKEN (written by the vault
# write-file step). Keeps a copy of every build under /workspace/deploys/<name>/
# so any earlier build can be rolled back by deploying its file again.
set -euo pipefail

SRC="${1:?usage: deploy-html-worker.sh <file.html> [worker-name]}"
NAME="${2:-doyouni-ghost}"
CF_TOKEN="${CF_TOKEN:-/home/sandbox/.vault/cloudflare-api-token-salawat-bot-deploy-b02f8d/password}"
ACCOUNT="5b26d4797b41e3a9fd1546523ea5496f"
WORK="/workspace/deploys/$NAME"
STAMP="$(date +%Y%m%d-%H%M%S)"

mkdir -p "$WORK" /workspace/build
cp "$SRC" "$WORK/$STAMP.html"
SHA=$(sha256sum "$SRC" | cut -d' ' -f1)
BYTES=$(wc -c < "$SRC")

python3 /workspace/make_html_worker.py "$SRC" /workspace/build/main.mjs >/dev/null

curl -sS -m 120 -X PUT \
  "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/scripts/$NAME" \
  -H "Authorization: Bearer $(cat "$CF_TOKEN")" \
  -F "metadata={\"main_module\":\"main.mjs\",\"compatibility_date\":\"2026-12-01\"};type=application/json" \
  -F "main.mjs=@/workspace/build/main.mjs;type=application/javascript+module" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print("deploy:", "ok" if d.get("success") else d.get("errors"))'

curl -sS -m 30 -X POST \
  "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/scripts/$NAME/subdomain" \
  -H "Authorization: Bearer $(cat "$CF_TOKEN")" -H 'Content-Type: application/json' \
  -d '{"enabled":true,"previews_enabled":false}' \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print("route:", "ok" if d.get("success") else d.get("errors"))'

URL="https://$NAME.tom-salawat.workers.dev"
sleep 3
curl -sS -m 60 -o /tmp/served-check.html "$URL/"
SERVED_SHA=$(sha256sum /tmp/served-check.html | cut -d' ' -f1)
if [ "$SERVED_SHA" = "$SHA" ]; then MATCH="byte-identical"; else MATCH="MISMATCH"; fi

echo "url:   $URL"
echo "bytes: $BYTES"
echo "sha:   $SHA"
echo "check: $MATCH"
echo "kept:  $WORK/$STAMP.html"
