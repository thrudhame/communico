#!/bin/sh
# The qualified engine: one pinned source tree, one ordered patch series.
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cache=${COMMUNICO_NATIVE_CACHE:-"$root/.native-cache"}
mkdir -p "$cache" "$root/.native"
cache=$(CDPATH='' cd -- "$cache" && pwd)
pin=607bff9fd0e547a25a97b3bf06e83bcc5d99d53c
set -- \
  "$root/native/turso-ffi/patches/turso-pr-9770.patch" \
  "$root/native/turso-ffi/patches/turso-space-01-checkpoint.patch" \
  "$root/native/turso-ffi/patches/turso-space-02-cold-open.patch" \
  "$root/native/turso-ffi/patches/turso-space-03-scratch.patch"

patch_hashes() {
  for patch do
    hash=$(sha256sum < "$patch") || return
    printf '%s\n' "${hash%% *}"
  done
}

# Start from the pin, not the cached index. A separate fresh index also avoids
# trusting cached file stat information, skip-worktree or assume-unchanged.
validate_source() (
  tree=$1
  shift
  test -d "$tree/.git" && test ! -L "$tree" && test ! -L "$tree/.git" || exit 1
  test "$(git -C "$tree" rev-parse HEAD)" = "$pin" || exit 1
  indexed=$(git -C "$tree" write-tree) || exit 1
  export GIT_INDEX_FILE="$work/verify-index"
  git -C "$tree" read-tree "$pin" || exit 1
  for patch do
    git -C "$tree" apply --cached "$patch" || exit 1
  done
  expected=$(git -C "$tree" write-tree) || exit 1
  test "$indexed" = "$expected" || exit 1
  git -C "$tree" -c core.filemode=true add --all --force -- . || exit 1
  test "$(git -C "$tree" write-tree)" = "$expected" || exit 1
  # The index applies Git's clean filters; Cargo reads the worktree bytes.
  git -C "$tree" ls-files --stage -z > "$work/raw-index" || exit 1
  cd "$tree" || exit 1
  deno run --no-config --allow-read=. \
    "$root/tools/native-source-bytes.ts" < "$work/raw-index"
)

stage_source() (
  seed=${COMMUNICO_TURSO_SEED:-"$cache/turso"}
  if [ ! -d "$seed" ]; then
    seed=https://github.com/tursodatabase/turso.git
  else
    seed=$(realpath "$seed")
  fi
  cd "$work"
  git init --quiet --object-format=sha1 tree
  git -C tree fetch --quiet --depth 1 "$seed" "$pin"
  # Materialize the pinned blobs, not a filtered checkout (the tree includes
  # explicit CRLF attributes). Patches and future validation still use Git.
  printf '%s\n' '* -text -eol -filter -working-tree-encoding -ident' > tree/.git/info/attributes
  git -C tree checkout --quiet --detach "$pin"
  for patch do
    git -C tree apply --index "$patch"
  done
  rm -- tree/.git/info/attributes
)

hashes=$(patch_hashes "$@")
patches=$(printf '%s\n' "$hashes" | paste -sd ',' -)
series=$(printf '%s\n' "$hashes" | sha256sum)
# Do not reuse caches materialized before raw-byte qualification.
source="$cache/turso-$pin-${series%% *}-raw"
(
  flock -x 9
  work=$(mktemp -d "$cache/.turso-stage.XXXXXXXX")
  trap 'rm -rf -- "$work"' EXIT
  # Apply and attest the same patch bytes, even if the author is editing the
  # checkout while a build starts. The key must describe the snapshots.
  n=0
  for patch do
    if [ "$n" = 0 ]; then set --; fi
    n=$((n + 1))
    cp -- "$patch" "$work/$n.patch"
    set -- "$@" "$work/$n.patch"
  done
  test "$(patch_hashes "$@")" = "$hashes"
  candidate=$source
  if [ ! -e "$source" ] && [ ! -L "$source" ]; then
    stage_source "$@"
    candidate="$work/tree"
  fi
  if ! validate_source "$candidate" "$@"; then
    echo "native-build: invalid Turso source cache: $candidate" >&2
    exit 1
  fi
  if [ "$candidate" != "$source" ]; then
    mv -T -- "$candidate" "$source"
  fi
) 9>"$cache/.turso-source.lock"
printf 'turso-source=%s\n' "$source"
# The library states what it is: rev and version of the checkout, sha256 of
# the applied patches in order, and the manifest's feature set — all read at compile
# time (env!), so a build without these variables fails.
manifest="$root/native/turso-ffi/Cargo.toml"
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$source/Cargo.toml" | head -1)
dep=$(grep -E '^turso = ' "$manifest")
default_features=$(printf '%s\n' "$dep" | sed -n 's/.*default-features = \([a-z]*\).*/\1/p')
features=$(printf '%s\n' "$dep" | sed -n 's/.*features = \[\([^]]*\)\].*/\1/p' | tr -d ' "')
for value in "$version" "$default_features"; do
  if [ -z "$value" ]; then
    echo "native-build: cannot read turso version/default-features" >&2
    exit 1
  fi
done
export COMMUNICO_TURSO_VERSION="$version"
export COMMUNICO_TURSO_REV="$pin"
export COMMUNICO_TURSO_PATCHES="$patches"
export COMMUNICO_TURSO_DEFAULT_FEATURES="$default_features"
export COMMUNICO_TURSO_FEATURES="$features"
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$cache/target"}
cargo build --locked --release -j 2 --manifest-path "$root/native/turso-ffi/Cargo.toml" \
  --config "patch.crates-io.turso.path=\"$source/bindings/rust\"" \
  --config "patch.crates-io.turso_core.path=\"$source/core\""
cp "$CARGO_TARGET_DIR/release/libturso_ffi.so" "$root/.native/libturso_ffi.so"
sha256sum "$root/.native/libturso_ffi.so"
