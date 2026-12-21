#!/bin/sh
set -eu
if [ "$#" -ne 1 ]; then
    echo 'usage: sh tools/smoke-docker.sh <local-image>' >&2
    exit 2
fi

engine=${CONTAINER_ENGINE:-docker}
scratch=$(mktemp -d "${TMPDIR:?set TMPDIR to a writable workspace}/communico-oci.XXXXXXXX")
volume=${scratch##*/}
container=

cleanup() {
    status=$?
    if [ -n "$container" ]; then
        if [ "$status" -ne 0 ]; then
            "$engine" logs "$container" >&2 || :
        fi
        "$engine" rm -f "$container" >/dev/null
    fi
    "$engine" volume rm "$volume" >/dev/null
    rmdir "$scratch"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

wait_http() {
    attempts=0
    while [ "$attempts" -lt 90 ]; do
        if curl --noproxy '*' -fsS --max-time 2 "$1" 2>/dev/null; then
            return 0
        fi
        [ "$("$engine" inspect --format '{{.State.Running}}' "$container")" = true ] ||
            break
        attempts=$((attempts + 1))
        sleep 1
    done
    echo "Timed out waiting for $1" >&2
    return 1
}

"$engine" volume create "$volume" >/dev/null
container=$("$engine" run -d --pull=never -v "$volume:/data" \
    -p 127.0.0.1::80 -p 127.0.0.1::8008 "$1")
setup="http://$("$engine" port "$container" 80/tcp)"
matrix="http://$("$engine" port "$container" 8008/tcp)"

status=$(wait_http "$setup/api/v1/setup/status")
printf '%s\n' "$status" | jq -e '.setupRequired == true' >/dev/null
wizard=$(curl --noproxy '*' -fsS --max-time 5 "$setup/")
printf '%s\n' "$wizard" | grep -Fq '<title>Communico Admin</title>'
"$engine" exec "$container" /usr/local/bin/communico-healthcheck.sh
echo 'Setup Mode: status, bundled UI and image healthcheck OK'

reply=$(curl --noproxy '*' -fsS --max-time 30 \
    -H "Origin: $setup" -H 'Content-Type: application/json' \
    --data '{"serverName":"smoke.example","publicUrl":"https://smoke.example","username":"admin","displayName":"Smoke Admin","password":"container smoke test","mediaCacheBytes":1073741824,"adminBind":"0.0.0.0","adminPort":8009,"allowUnencryptedCreation":false,"federationEnabled":false}' \
    "$setup/api/v1/setup/home")
printf '%s\n' "$reply" | jq -e '.ok == true and .role == "home"' >/dev/null
versions=$(wait_http "$matrix/_matrix/client/versions")
printf '%s\n' "$versions" | jq -e '.versions | index("v1.16") != null' >/dev/null
"$engine" exec "$container" /usr/local/bin/communico-healthcheck.sh
"$engine" exec --user 1000:1000 "$container" sh -ec '
    test -s /data/communico.toml
    test -s /data/.store/server/data.db
    test -d /data/.media
'
owner=$("$engine" exec "$container" stat -c %u:%g /data/communico.toml)
test "$owner" = 1000:1000
echo 'Live Home: Matrix versions, image healthcheck and persistent data OK'
