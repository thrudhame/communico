#!/usr/bin/env bash
set -euo pipefail
test "$(hostname)" = communico-core-2
test "$(uname -m)" = x86_64
umask 077
work=$(realpath "${1:?pass the CT 812 workspace}")
case "$work" in "$HOME"/w/*) ;; *) exit 2;; esac
cd "$(dirname "$0")/../../.."
export PATH="$HOME/.deno/bin:$PATH"
export DENO_DIR="${DENO_DIR:-$HOME/.cache/deno}"
mkdir -p "$work/stock" "$work/tmp"
exec 9>"$work/fixture.lock"
flock -n 9
run=$(mktemp -d "$work/tmp/s.XXXXXX")
trap 'chmod -R u+w "$run"; rm -rf -- "$run"' EXIT
export TMPDIR="$run" TURSO_TMPDIR="$run" XDG_CACHE_HOME="$run/cache"
export COMMUNICO_EGRESS_ALLOWLIST=127.0.0.1/32,127.0.0.2/32
export COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDCREATION=true
export COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDJOINING=true
export COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDMESSAGES=true

download() {
  local file="$work/stock/$1" digest=$2 url=$3
  if ! test -f "$file"; then
    curl --fail --silent --show-error --location --max-time 120 "$url" -o "$run/$1"
    printf '%s  %s\n' "$digest" "$run/$1" | sha256sum -c
    mv "$run/$1" "$file"
  fi
  printf '%s  %s\n' "$digest" "$file" | sha256sum -c
}

# GitHub release asset and PyPI Linux x86_64 / CPython abi3 wheel.
element=element-v1.12.34
download "$element.tar.gz" 03cb9ca5f791ffa4741e0d3720267a2b0fbef18b26b2ed01268f04f59e3301ed \
  "https://github.com/element-hq/element-web/releases/download/v1.12.34/$element.tar.gz"
wheel=matrix_synapse-1.156.0-cp310-abi3-manylinux_2_28_x86_64.whl
download "$wheel" d159025c4e033f02507cd013e4eebef1c0740062df9ab23305b6da73ef9cad53 \
  "https://files.pythonhosted.org/packages/ad/48/766ab6abaca6d96e702849ed0952da34ec9478378dcf1440fbeb8b84798a/$wheel"
tar -xzf "$work/stock/$element.tar.gz" -C "$run"
test "$(cat "$run/$element/version")" = v1.12.34
python3 -m venv "$run/venv"
if ! "$run/venv/bin/pip" --isolated install --no-cache-dir --only-binary=:all: \
    "$work/stock/$wheel" >"$run/pip.log" 2>&1; then
  tail -20 "$run/pip.log" >&2
  exit 1
fi
test "$("$run/venv/bin/python" -c 'import synapse; print(synapse.__version__)')" = 1.156.0
chromium --version
deno run --check --allow-net --allow-env --allow-read --allow-write --allow-run \
  --allow-ffi --allow-sys=uid,umask,ca,statfs \
  tests/integration/restore-log/stock.ts "$run" "$run/$element"
echo 'RESTORE LOG STOCK OK'
