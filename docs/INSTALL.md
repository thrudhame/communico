# Installing Communico

To try Communico on your computer, use the [quick start](../README.md#install-communico).
For a persistent installation, choose a [Linux service](#linux-service) or
[Docker and Podman](#docker-and-podman). Then set up
[Matrix discovery](#matrix-discovery) for your domain.

## Linux service

These steps work in an LXC or on a host running systemd.

Use a glibc-based Linux system such as Debian 13 or Ubuntu 24.04. The release
binary includes the Setup Wizard, Admin UI, Matrix routes and native Turso
library. Deno, Node and Rust are only needed to build it.

Inside the LXC or on the installation host, run these commands as root.
To use a different version, choose a tag with Linux binaries on the
[Releases page](https://github.com/thrudhame/communico/releases).

```sh
tag=v0.1.3
case "$(uname -m)" in
  x86_64) arch=x86_64 ;;
  aarch64) arch=arm64 ;;
  *) echo 'Supported architectures: x86_64 and arm64' >&2; exit 1 ;;
esac
binary=communico-linux-$arch
release=https://github.com/thrudhame/communico/releases/download/$tag
curl -fLO "$release/$binary" &&
  curl -fLO "$release/SHA256SUMS" &&
  awk -v binary="$binary" '$2 == binary' SHA256SUMS | sha256sum -c - &&
  install -m 0755 "$binary" /usr/local/bin/communico &&
  communico --version
```

Install the service and start Communico:

```sh
(getent passwd communico >/dev/null ||
  useradd --system --user-group --home-dir /var/lib/communico \
    --shell /usr/sbin/nologin communico) &&
  curl -fLo communico.service \
    "https://raw.githubusercontent.com/thrudhame/communico/$tag/deploy/systemd/communico.service" &&
  install -m 0644 communico.service /etc/systemd/system/communico.service &&
  systemctl daemon-reload &&
  systemctl enable --now communico &&
  journalctl -u communico -f
```

On a trusted network, open `http://<server-ip>/` and follow the Setup Wizard.
The service runs as the `communico` user and can bind port 80. First setup
writes `/var/lib/communico/config/communico.toml`; the store and media use
that same working directory by default. After setup, the Matrix listener
uses port 8008 and the Admin UI uses the address and port chosen in the wizard.

For an interactive launch without systemd, run `communico` as an unprivileged
user from a dedicated writable directory. Set `COMMUNICO_SETUP_PORT=8000` to
choose an explicit non-privileged setup port. Run `communico --help` for the
operator commands. Run them as the server user, from the same working directory
and with the same configuration overrides as the running server.

## Docker and Podman

From this repository, start a Home node with a persistent data volume:

```sh
cd deploy/docker
docker compose -p communico-home -f docker-compose.home.yml up -d
```

Use `podman compose` in place of `docker compose` for rootless Podman. Open
`http://127.0.0.1:8080/` and follow the Setup Wizard. To reach the Admin UI on
the published port `8009`, choose `0.0.0.0` and `8009` for its bind inside the
container. The template keeps Setup, Matrix (`8008`) and Admin UI on the
host's loopback. For Facade enrollment, TLS, and volume ownership, see the
[Docker and Podman guide](../deploy/docker/README.md).

## DigitalOcean Facade

The [DigitalOcean Facade guide](../deploy/digitalocean/README.md) shows how to
launch a ready-to-pair Facade using the Control Panel, `doctl`, or a Packer image.
You can [check the pairing](screenshots/admin-facade.webp) in the Admin UI.
See [Facade and roaming](FACADE.md) for managed HTTPS and LAN access.

## Matrix discovery

Home and an enrolled facade both serve `/.well-known/matrix/client` and
`/.well-known/matrix/server` from their own config, without forwarding either
request. Point `https://<server-name-hostname>/` on port 443 at the listener
that should answer discovery. No separate server for the files is needed.

Set `wellknown.client` to the public client API base URL (including `https://`,
without `/_matrix`). An empty URL returns 404. The JSON response allows
cross-origin reads. `wellknown.clientextra` is a JSON object written as a TOML
string: use namespaced keys, and only include public information. Generated
properties take precedence. `wellknown.identity` optionally advertises an
identity server, without implementing one.

Enable `federation.serveserverwellknown` to publish `server.name` as the
federation target, adding port 443 if the name has none. Set
`federation.wellknown` to advertise a different target. The switch defaults to
false; an explicit target still opts in when `federation.enabled` is true,
as before. Discovery does not enable federation on the advertised target.
Successful answers are cacheable for `wellknown.clientmaxage` and
`federation.wellknownmaxage` seconds, respectively.

**Public facade:** For users on `example.org` who connect to
`matrix.example.net`, configure the enrolled facade as follows and route
the identity domain's HTTPS discovery paths to it. The client and federation
APIs must also be reachable at the advertised addresses. Home can remain private.

```toml
[wellknown]
client = "https://matrix.example.net/"
clientextra = '{"org.example.help": {"url": "https://example.org/help"}}'

[federation]
serveserverwellknown = true
wellknown = "matrix.example.net:443"
```

**Direct home (no facade):** With `server.name = "example.org"`, make
the home's Matrix listener available at `https://example.org/` and set
`wellknown.client = "https://example.org/"` and
`federation.serveserverwellknown = true`. The server document will advertise
`example.org:443`. If exposing Communico's TLS listener directly on 443,
enable federation and configure its `port`, `cert` and `key` accordingly.
If using a TLS reverse proxy, pass the two root discovery paths through to
Communico unchanged.

`wellknown.support.page` and the `admin`/`security` `mxids`/`emails` lists
publish public support information; no page or contacts returns 404.
