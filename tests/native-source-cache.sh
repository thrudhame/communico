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

if [ "${TEST_CACHE_BASELINE:-}" = 1 ]; then
  # The old builder has no local seed option. Provide its disposable cache.
  cp -R -- "$seed" "$COMMUNICO_NATIVE_CACHE/turso"
fi
build || { cat "$work/build.log" >&2; exit 1; }
source=$(sed -n 's/^turso-source=//p' "$work/build.log")
# The pre-qualification builder used this directory and did not report it.
source=${source:-"$COMMUNICO_NATIVE_CACHE/turso"}
build || { cat "$work/build.log" >&2; exit 1; }
printf 'unexpected\n' > "$source/cargo-local.toml"
refuses_before_cargo 'untracked file'
rm -- "$source/cargo-local.toml"
printf 'unexpected\n' >> "$source/Cargo.toml"
refuses_before_cargo 'unstaged change'
git -C "$source" add Cargo.toml
refuses_before_cargo 'staged change'
echo 'source qualification: fresh, hit, untracked, unstaged and staged checks passed'
