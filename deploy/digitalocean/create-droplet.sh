#!/bin/bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: create-droplet.sh [--name NAME] [--region REGION] [--size SIZE]
                         [--ssh-keys IDS_OR_FINGERPRINTS] [--version latest|vX.Y.Z]
                         [--dry-run]

Defaults: communico-facade, nyc3, s-1vcpu-1gb, latest.
Use a comma-separated list for --ssh-keys.
--dry-run prints the create command without calling doctl.
EOF
}

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

name=communico-facade
region=nyc3
size=s-1vcpu-1gb
ssh_keys=
version=latest
dry_run=false

while (( $# > 0 )); do
  case "$1" in
    --name|--region|--size|--ssh-keys|--version)
      [[ -n ${2:-} && $2 != -* ]] || fail "Missing value for $1."
      case "$1" in
        --name) name=$2 ;;
        --region) region=$2 ;;
        --size) size=$2 ;;
        --ssh-keys) ssh_keys=$2 ;;
        --version) version=$2 ;;
      esac
      shift 2
      ;;
    --dry-run) dry_run=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown option: $1. See --help." ;;
  esac
done

[[ $version == latest || $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  fail '--version must be latest or vX.Y.Z.'

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
user_data=$script_dir/cloud-init-facade.yaml
releases=https://github.com/thrudhame/communico/releases
release=$releases/latest/download
if [[ $version != latest ]]; then
  release=$releases/download/$version
  temp_dir=$(mktemp -d)
  trap 'rm -rf -- "$temp_dir"' EXIT
  sed "/^ *release=/s|/latest/download$|/download/$version|" \
    "$user_data" > "$temp_dir/cloud-init-facade.yaml"
  user_data=$temp_dir/cloud-init-facade.yaml
fi

command=(doctl compute droplet create "$name"
  --region "$region" --size "$size" --image ubuntu-24-04-x64
  --tag-names communico-facade-setup --user-data-file "$user_data"
  --wait --format 'ID,PublicIPv4' --no-header --output text)
if [[ -n $ssh_keys ]]; then
  command+=(--ssh-keys "$ssh_keys")
fi

if "$dry_run"; then
  printf '# Release: %s\n' "$release"
  printf '%q' "${command[0]}"
  printf ' %q' "${command[@]:1}"
  printf '\n'
  exit 0
fi

command -v doctl >/dev/null || fail 'Install doctl and run doctl auth init first.'
result=$("${command[@]}") || {
  [[ -z $result ]] || printf 'Droplet ID and IP: %s\n' "$result" >&2
  fail 'Check the DigitalOcean Control Panel before retrying: the Droplet may already exist.'
}
read -r droplet_id public_ip <<< "$result"
[[ $public_ip =~ ^[0-9]+(\.[0-9]+){3}$ ]] ||
  fail "Droplet $droplet_id has no public IPv4 yet. Check the DigitalOcean Control Panel."
printf 'Open http://%s/ to pair your Communico Facade\n' "$public_ip"
printf '%s\n' 'Cloud-init may still be installing Communico. If needed, wait and reload.'
