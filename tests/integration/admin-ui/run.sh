#!/usr/bin/env bash
# Run from the checkout on CT 812 after building web/dist and staging .native.
set -euo pipefail

W=$(realpath "${1:?Usage: run.sh /home/tester/w/aui3}")
cd "$(dirname "$0")/../../.."
test -r web/dist/manifest.json
test -x /usr/bin/chromium
mkdir -p "$W/t" "$W/log"
export DENO_DIR="${DENO_DIR:-$HOME/.cache/deno}"
export HOME="$W/t" TMPDIR="$W/t" TURSO_TMPDIR="$W/t"
export XDG_CONFIG_HOME="$W/t/config" XDG_CACHE_HOME="$W/t/cache"
export COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDCREATION=true
export COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDJOINING=true
export COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDMESSAGES=true
deno run --check --allow-net=127.0.0.1 --allow-env --allow-read --allow-write \
  --allow-run=/usr/bin/chromium,"$(command -v deno)" \
  tests/integration/admin-ui/scenario.ts "$W/log"
