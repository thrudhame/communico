#!/bin/sh
set -eu

start_as_service_user() {
    uid=${PUID:-1000}
    gid=${PGID:-1000}
    case "$uid:$gid" in
        *[!0-9:]*) echo 'PUID and PGID must be numeric IDs' >&2; exit 1 ;;
    esac
    if ! [ "$uid" -gt 0 ] || ! [ "$gid" -gt 0 ]; then
        echo 'PUID and PGID must be positive IDs' >&2
        exit 1
    fi

    # Only fix the mount root. Existing data must already belong to this UID/GID.
    if [ "$(stat -c '%u:%g' /data)" != "$uid:$gid" ]; then
        chown -- "$uid:$gid" /data
    fi
    exec gosu "$uid:$gid" "$binary" "$@"
}

binary=$(dirname -- "$0")/communico
if [ "$(id -u)" -eq 0 ]; then
    start_as_service_user "$@"
fi
exec "$binary" "$@"
