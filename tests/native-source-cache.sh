#!/bin/sh
# Exercise source qualification, not Cargo (the native ABI gate builds for real).
# Run in the project test guest with its disk-backed TMPDIR and local pin seed.
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
seed=$(realpath "${1:?pass a local checkout holding the pinned Turso commit}")
work=$(mktemp -d "${TMPDIR:?}/native-source.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/project/tools" "$work/project/native/turso-ffi" "$work/bin" "$work/cache"
cp "$root/tools/native-build.sh" "$work/project/tools/"
cp "$root/tools/native-source-bytes.ts" "$work/project/tools/"
cp -R "$root/native/turso-ffi/patches" "$work/project/native/turso-ffi/"
cp "$root/native/turso-ffi/Cargo.toml" "$work/project/native/turso-ffi/"
cat > "$work/bin/cargo" <<'CARGO'
#!/bin/sh
set -eu
printf 'cargo\n' >> "$TEST_BUILD_CALLS"
mkdir -p "$CARGO_TARGET_DIR/release"
touch "$CARGO_TARGET_DIR/release/libturso_ffi.so"
CARGO
chmod +x "$work/bin/cargo"
export PATH="$work/bin:$PATH" COMMUNICO_NATIVE_CACHE="$work/cache"
export COMMUNICO_TURSO_SEED="$seed" CARGO_TARGET_DIR="$work/target"
export TEST_BUILD_CALLS="$work/calls"
export GIT_ALLOW_PROTOCOL=file

build() {
  sh "$work/project/tools/native-build.sh" > "$work/build.log" 2>&1
}

refuses_before_cargo() {
  calls=$(wc -l < "$TEST_BUILD_CALLS")
  if build || [ "$(wc -l < "$TEST_BUILD_CALLS")" != "$calls" ]; then
    echo "unexpected engine $1 reached Cargo" >&2
    return 1
  fi
  grep -q 'native-build: invalid Turso source cache' "$work/build.log"
}

relative_seed() (
  export COMMUNICO_NATIVE_CACHE="$work/relative-cache" COMMUNICO_TURSO_SEED=local-seed
  ln -s -- "$seed" "$work/local-seed"
  cd "$work"
  build || { echo 'relative seed failed' >&2; cat "$work/build.log" >&2; return 1; }
  grep -q '^turso-source=' "$work/build.log"
)

refuses_crlf_source() {
  # Git normalizes this file, but Cargo would read the different raw bytes.
  git -C "$source" config core.autocrlf true
  git -C "$source" show :core/lib.rs | sed 's/$/\r/' > "$source/core/lib.rs"
  refuses_before_cargo 'CRLF-normalized file'
  git -C "$source" show :core/lib.rs > "$source/core/lib.rs"
}

if [ "${2:-}" = relative ]; then
  relative_seed
  exit
fi
if [ "${2:-}" = sha256-default ]; then
  GIT_DEFAULT_HASH=sha256 relative_seed
  exit
fi
if [ "${2:-}" = comma ]; then
  export COMMUNICO_NATIVE_CACHE="$work/cache,local"
  build || { cat "$work/build.log" >&2; exit 1; }
  exit
fi
if [ "${TEST_CACHE_BASELINE:-}" = 1 ]; then
  # The old builder has no local seed option. Provide its disposable cache.
  cp -R -- "$seed" "$COMMUNICO_NATIVE_CACHE/turso"
fi
build || { cat "$work/build.log" >&2; exit 1; }
source=$(sed -n 's/^turso-source=//p' "$work/build.log")
# The pre-qualification builder used this directory and did not report it.
source=${source:-"$COMMUNICO_NATIVE_CACHE/turso"}
gradle=bindings/java/example/gradlew.bat
if [ "${TEST_CACHE_BASELINE:-}" != 1 ]; then
  git -C "$source" show ":$gradle" > "$work/gradle-blob"
  cmp "$work/gradle-blob" "$source/$gradle"
fi
build || { cat "$work/build.log" >&2; exit 1; }
printf 'unexpected\n' > "$source/cargo-local.toml"
refuses_before_cargo 'untracked file'
rm -- "$source/cargo-local.toml"
refuses_crlf_source
printf 'unexpected\n' >> "$source/Cargo.toml"
refuses_before_cargo 'unstaged change'
git -C "$source" add Cargo.toml
refuses_before_cargo 'staged change'
relative_seed
GIT_DEFAULT_HASH=sha256 COMMUNICO_NATIVE_CACHE="$work/cache,local" build || {
  cat "$work/build.log" >&2
  exit 1
}
echo 'source qualification: fresh, hit, untracked, unstaged, staged, raw bytes and relative seed passed'
