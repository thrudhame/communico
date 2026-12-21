#!/usr/bin/env bash
# Run inside CT 812 from a workspace with the built Admin UI and native library.
set -euo pipefail

W=$(realpath "${1:?Usage: run.sh /home/tester/w/setup01/e2e}")
cd "$(dirname "$0")/../../.."
test -r web/dist/manifest.json
test -x /usr/bin/chromium
mkdir -p "$W/t" "$W/log"
export DENO_DIR="${DENO_DIR:-$HOME/.cache/deno}"
export TMPDIR="${TMPDIR:-$W/t}" TURSO_TMPDIR="${TURSO_TMPDIR:-$W/t}"
export HOME="$W/t" XDG_CONFIG_HOME="$W/t/config" XDG_CACHE_HOME="$W/t/cache"
deno run --check --allow-net=127.0.0.1 --allow-env --allow-read --allow-write \
  --allow-run=/usr/bin/chromium,"$(command -v deno)" \
  tests/integration/setup-wizard/scenario.ts "$W/log"
