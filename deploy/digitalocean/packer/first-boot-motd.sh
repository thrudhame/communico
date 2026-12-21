#!/bin/sh

printf '\nCommunico Facade\n'
if [ -f /var/lib/communico/communico.toml ]; then
  printf '%s\n' 'Check live status: systemctl status communico-facade'
else
  public_ip=$(curl --fail --silent --max-time 2 --noproxy '*' \
    http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address) || public_ip=
  printf 'Open http://%s/ to pair your Communico Facade\n' "${public_ip:-<public-ip>}"
fi
