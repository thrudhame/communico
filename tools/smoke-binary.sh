#!/bin/sh
# Python only checks the HTTP results; the server is the installed binary.
set -eu
if [ "$#" -ne 2 ]; then
  echo 'usage: sh tools/smoke-binary.sh <binary> <scratch-directory>' >&2
  exit 2
fi
binary=$(realpath "$1")
mkdir -p "$2"
scratch=$(mktemp -d "$(realpath "$2")/run.XXXXXXXX")
pid=
cleanup() {
  status=$?
  if [ -n "$pid" ]; then
    kill -TERM "$pid" 2>/dev/null || :
    wait "$pid" || :
  fi
  if [ "$status" -ne 0 ]; then
    if [ -f "$scratch/server.log" ]; then cat "$scratch/server.log" >&2; fi
    echo "BINARY SMOKE FAILED: $scratch" >&2
  else
    rm -rf -- "$scratch"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkdir "$scratch/bin" "$scratch/work"
install -m 755 "$binary" "$scratch/bin/communico"
binary=$scratch/bin/communico
work=$scratch/work
cd "$work"
test -z "$(ls -A)"
version=$("$binary" --version)
printf '%s\n' "$version" | grep -Eq '^communico [0-9]+\.[0-9]+\.[0-9]+$'
test "$("$binary" -V)" = "$version"
"$binary" --help | grep -q '^Usage: communico'
"$binary" -h | grep -q '^Usage: communico'
printf '%s\n' "$version"

setup=http://127.0.0.1:18090
matrix=http://127.0.0.1:18091
admin=http://127.0.0.1:18092
clean_environment() {
  exec env -i PATH="$PATH" TMPDIR="${TMPDIR:-$scratch}" \
    TURSO_TMPDIR="${TURSO_TMPDIR:-${TMPDIR:-$scratch}}" \
    "$@"
}
run_binary() {
  clean_environment \
    COMMUNICO_CONFIG="$work/communico.toml" COMMUNICO_SETUP_PORT=18090 \
    COMMUNICO_SETUP_BIND=127.0.0.1 COMMUNICO_SERVER_PORT=18091 \
    "$binary" "$@"
}

http() {
  curl -fsS --noproxy '*' --max-time 5 "$@"
}
wait_http() {
  attempts=0
  until http "$@" 2>/dev/null; do
    kill -0 "$pid" 2>/dev/null || return 1
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 80 ]; then
      echo "Timed out waiting for $1" >&2
      return 1
    fi
    sleep 0.25
  done
}

smoke_thumbnail() {
  token=$(http -H 'Content-Type: application/json' \
    --data '{"type":"m.login.password","identifier":{"type":"m.id.user","user":"admin"},"password":"binary smoke test"}' \
    "$matrix/_matrix/client/v3/login" |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["access_token"])')
  python3 - "$scratch/upload.png" <<'PY'
import struct, sys, zlib

def chunk(kind, data):
    return (struct.pack(">I", len(data)) + kind + data
            + struct.pack(">I", zlib.crc32(kind + data)))

with open(sys.argv[1], "wb") as image:
    image.write(b"\x89PNG\r\n\x1a\n"
                + chunk(b"IHDR", struct.pack(">IIBBBBB", 4, 4, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress((b"\0" + b"\xff" * 12) * 4))
                + chunk(b"IEND", b""))
PY
  media=$(http -H "Authorization: Bearer $token" -H 'Content-Type: image/png' \
    --data-binary "@$scratch/upload.png" "$matrix/_matrix/media/v3/upload" |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["content_uri"])')
  http -H "Authorization: Bearer $token" \
    "$matrix/_matrix/client/v1/media/thumbnail/${media#mxc://}?width=2&height=2&method=scale" \
    > "$scratch/thumbnail.png"
  python3 -c '
import struct, sys
with open(sys.argv[1], "rb") as image:
    header = image.read(24)
assert header[:8] == b"\x89PNG\r\n\x1a\n"
assert struct.unpack(">II", header[16:24]) == (2, 2)
' "$scratch/thumbnail.png"
  echo 'Bundled thumbnail worker resized an uploaded image: HTTP 200'
}

(run_binary) > "$scratch/server.log" 2>&1 &
pid=$!
wait_http "$setup/api/v1/setup/status" > "$scratch/setup.json"
python3 -c '
import json, sys
with open(sys.argv[1]) as result:
    assert json.load(result)["setupRequired"] is True
' "$scratch/setup.json"
http "$setup/" > "$scratch/setup.html"
grep -q '<title>Communico Admin</title>' "$scratch/setup.html"
asset=$(grep -oE 'src="[^"]+\.js"' "$scratch/setup.html" | cut -d '"' -f 2)
test -n "$asset"
asset=${asset#./}
http "$setup/${asset#/}" > "$scratch/setup.js"
test -s "$scratch/setup.js"
echo 'Setup status and bundled UI: HTTP 200'

http -c "$scratch/cookies" -H "Origin: $setup" -H 'Content-Type: application/json' \
  --data '{"serverName":"smoke.example","publicUrl":"https://smoke.example","username":"admin","displayName":"Smoke Admin","password":"binary smoke test","mediaCacheBytes":1073741824,"adminBind":"127.0.0.1","adminPort":18092,"allowUnencryptedCreation":false,"federationEnabled":false}' \
  "$setup/api/v1/setup/home" > "$scratch/home.json"
python3 -c '
import json, sys
with open(sys.argv[1]) as result:
    reply = json.load(result)
assert reply["ok"] is True and reply["role"] == "home"
' "$scratch/home.json"
test -s "$work/communico.toml"
test -s "$work/.store/server/data.db"
set -- "$work"/.communico-native/libturso_ffi-*.so
test "$#" -eq 1 && test -x "$1" && test -s "$1"
echo 'Home setup initialized the store using the extracted native library'

wait_http "$matrix/_matrix/client/versions" > "$scratch/versions.json"
python3 -c '
import json, sys
with open(sys.argv[1]) as result:
    assert "v1.16" in json.load(result)["versions"]
' "$scratch/versions.json"
echo 'Matrix versions: HTTP 200'
http -b "$scratch/cookies" "$admin/api/v1/status" > "$scratch/admin.json"
http -b "$scratch/cookies" "$admin/api/v1/session" > "$scratch/session.json"
python3 -c '
import json, sys
with open(sys.argv[1]) as result:
    assert json.load(result)["status"]["server"] == "smoke.example"
with open(sys.argv[2]) as result:
    assert json.load(result)["user"]["userId"] == "@admin:smoke.example"
' "$scratch/admin.json" "$scratch/session.json"
echo 'Admin status and created admin session: HTTP 200'
smoke_thumbnail

(run_binary config --shell) > "$scratch/config.sh"
test -s "$scratch/config.sh"
test "$(run_binary rooms list)" = 'no rooms'
(run_binary backup "$scratch/backup") > "$scratch/backup.json"
test -s "$scratch/backup/manifest.json"
echo 'Operator config and rooms commands: OK'

kill -TERM "$pid"
wait "$pid"
pid=
grep -q 'shutdown: store closed' "$scratch/server.log"
echo 'SIGTERM shutdown: exit 0'

mkdir "$scratch/restore"
cd "$scratch/restore"
(clean_environment "$binary" restore "$scratch/backup") > "$scratch/restore.json"
test -s .store/server/data.db
grep -Fq './.native/libturso_ffi.so' .store/deployment/communico.toml
echo 'Operator backup and offline restore: OK'
echo 'BINARY SMOKE OK'
