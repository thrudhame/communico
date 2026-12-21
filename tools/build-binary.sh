#!/bin/sh
set -eu
cd "$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) arch=x86_64 ;;
  Linux/aarch64) arch=arm64 ;;
  *) echo 'build-binary: requires native Linux x86_64 or arm64' >&2; exit 1 ;;
esac

if [ ! -f .native/libturso_ffi.so ]; then
  echo 'build-binary: run deno task native first' >&2
  exit 1
fi
if [ ! -f web/dist/manifest.json ] || [ ! -f web/dist/index.html ]; then
  echo 'build-binary: run deno task build:web first' >&2
  exit 1
fi

binary=communico-linux-$arch
mkdir -p dist
deno compile --frozen \
  --allow-net --allow-env --allow-read --allow-write --allow-ffi \
  --allow-sys=uid,umask,ca,statfs --allow-run=openssl,gpg,gpgconf \
  --include defaults/communico.toml \
  --include web/dist \
  --include api/endpoints/matrix \
  --include api/engine/media/thumbnail-worker.ts \
  --include .native/libturso_ffi.so \
  --output "dist/$binary" cli.ts
cd dist
sha256sum "$binary" > "$binary.sha256"
