#!/bin/sh
set -eu

http() {
    curl --disable --noproxy '*' --fail --silent --max-time 2 "$1"
}

setup_ready() {
    response=$(http "http://$setup_host:$1/api/v1/setup/status") || return 1
    printf '%s\n' "$response" | jq -e '.setupRequired == true' >/dev/null
}

matrix_ready() {
    # Reuse Communico's TOML layout, defaults and environment precedence.
    # The overlay may not exist yet, so config errors here simply mean not ready.
    config=$("$(dirname -- "$0")/communico" config 2>/dev/null) || return 1
    port=$(printf '%s\n' "$config" | jq -er '.server.port') || return 1
    response=$(http "http://127.0.0.1:$port/_matrix/client/versions") || return 1
    printf '%s\n' "$response" | jq -e '.versions | type == "array"' >/dev/null
}

setup_host=${COMMUNICO_SETUP_BIND:-0.0.0.0}
case "$setup_host" in
    0.0.0.0) setup_host=127.0.0.1 ;;
    ::) setup_host='[::1]' ;;
    \[*\]) ;;
    *:*) setup_host="[$setup_host]" ;;
esac

if [ -n "${COMMUNICO_SETUP_PORT:-}" ]; then
    setup_ready "$COMMUNICO_SETUP_PORT" && exit 0
else
    (setup_ready 80 || setup_ready 8000) && exit 0
fi
matrix_ready
