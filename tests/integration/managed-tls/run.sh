#!/usr/bin/env bash
set -euo pipefail
umask 077
W=$(realpath "${1:?CT workspace with staged Pebble required}")
: "${TMPDIR:?use disk-backed temporary storage}"
test "$(ip -o link show | cut -d: -f2)" = ' lo'
test -z "$(ip route show default; ip -6 route show default)"
ip addr add 192.168.90.2/32 dev lo
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
unset PEBBLE_VA_ALWAYS_VALID DENO_TLS_CA_STORE DENO_CERT
export NO_PROXY='*' no_proxy='*' PEBBLE_VA_NOSLEEP=1 PEBBLE_WFE_NONCEREJECT=0
export COMMUNICO_EGRESS_ALLOWLIST=127.0.0.0/8,::1/128
S=$(mktemp -d "$W/pebble-run.XXXXXXXX")
export MANAGED_TLS_TEST_DIR="$S"
mkdir "$S/empty"
ca= dns=
cleanup() {
  test -z "$ca" || { kill "$ca" 2>/dev/null || true; wait "$ca" || true; }
  test -z "$dns" || { kill "$dns" 2>/dev/null || true; wait "$dns" || true; }
  rm -rf -- "$S"
}
trap cleanup EXIT
trap 'exit 143' TERM
ROOT=$PWD
P="$W/pebble"
cp "$P/test/certs/pebble.minica.pem" "$S/api.pem"
# Validation resolves using challtestsrv (not the host resolver) and must
# connect to the production challenge handler's exact HTTP Host on port 80.
sed -e 's/0.0.0.0:/127.0.0.1:/g' -e 's/"httpPort": 5002/"httpPort": 80/' \
  "$P/test/config/pebble-config.json" > "$S/config.json"
"$W/bin/pebble-challtestsrv" -management 127.0.0.1:8055 -dns01 127.0.0.1:8053 \
  -defaultIPv4 127.0.0.2 -defaultIPv6 '' -http01 '' -https01 '' -tlsalpn01 '' > "$S/dns.log" 2>&1 &
dns=$!
(cd "$P"; exec "$W/bin/pebble" -config "$S/config.json" -dnsserver 127.0.0.1:8053) > "$S/ca.log" 2>&1 &
ca=$!
if ! timeout 25s bash -c '
  until test "$(dig +time=1 +tries=1 @127.0.0.1 -p 8053 +short logical.test A)" = 127.0.0.2 &&
    curl --disable -fsS --max-time 2 --cacert "$1/api.pem" --capath "$1/empty" https://localhost:15000/roots/0 -o "$1/issued.pem" &&
    curl --disable -fsS --max-time 2 --cacert "$1/api.pem" --capath "$1/empty" https://localhost:14000/dir > /dev/null; do sleep 1; done
' _ "$S" 2> "$S/preflight.log"; then
  echo 'Pebble DNS/API/management preflight failed' >&2
  tail -n 3 "$S/ca.log" "$S/dns.log" "$S/preflight.log" >&2
  exit 1
fi
if cmp -s "$S/api.pem" "$S/issued.pem"; then
  echo 'Pebble API and issued trust roots are not separate' >&2
  exit 1
fi
cd "$ROOT"
deno run --cached-only --allow-net --allow-env --allow-read --allow-write --allow-run --allow-ffi \
  --allow-sys=uid,umask,ca,statfs,networkInterfaces tests/integration/managed-tls/acceptance.ts
