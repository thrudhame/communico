# Installing Communico

To try Communico on your computer, use the [quick start](../README.md#install-communico).
For a persistent installation, choose [Proxmox VE](#proxmox-ve),
a [Linux service](#linux-service) or
[Docker and Podman](#docker-and-podman). Then set up
[Matrix discovery](#matrix-discovery) for your domain.

The Setup Welcome screen offers **Home server**, **Facade node**, and
**Restore from backup**. Choose **Restore from backup** to recover an existing
Home server with its backup destination and recovery kit; see
[Backup and restore](BACKUP.md#guided-recovery).

On the final Home setup screen, review your Matrix domain and first admin
account. To change the suggested storage, network or room settings, expand
**Advanced settings**. In v0.2.0 these controls are under **Essential settings**.

## Proxmox VE

Copy the [one-line install script from Scripts Underground](https://scripts-underground.org/lxc/communico/)
and run it in the Proxmox VE host shell. It creates an LXC and installs
Communico. From your trusted network, open `http://<container-ip>/` to finish
setup in your browser. For a Home server, keep that address for the Admin UI.

## Run the binary directly

For a local trial, follow the [quick start](../README.md#install-communico).
It uses `127.0.0.1:8000` so you can run as a regular user. To choose another
free port, change `COMMUNICO_SETUP_PORT`. The wizard defaults the **Port** next
to **Admin UI bind** to the live setup port (unless `COMMUNICO_ADMIN_HTTP_PORT`
is set in the environment, in which case that override takes precedence). Change
the port on the final screen (or update `COMMUNICO_ADMIN_HTTP_PORT`) only
if the Admin UI should use a different port.

Look for `setup: open` in the terminal on first launch. After setup or a
restart, look for `admin-http: listening on` to find the Admin UI address.
The later `Listening on` line for `8008` is for Matrix clients.
If the Admin address shows `0.0.0.0`, use the server's IP in your browser.
Restart with `./communico` from the same directory.

Without an explicit setup port, Communico tries `80` and falls back to `8000`
only if permission is denied. If the port is already in use, choose a free one.

## Linux service

These steps work in an LXC or on a host running systemd.

Use a glibc-based Linux system such as Debian 13 or Ubuntu 24.04. The release
binary includes the Setup Wizard, Admin UI, Matrix routes and native Turso
library. Deno, Node and Rust are only needed to build it.

Inside the LXC or on the installation host, run these commands as root.
To use a different version, choose a tag with Linux binaries on the
[Releases page](https://github.com/thrudhame/communico/releases).

```sh
tag=v0.2.1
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

Install the service:

```sh
(getent passwd communico >/dev/null ||
  useradd --system --user-group --home-dir /var/lib/communico \
    --shell /usr/sbin/nologin communico) &&
  curl -fLo communico.service \
    "https://raw.githubusercontent.com/thrudhame/communico/$tag/deploy/systemd/communico.service" &&
  install -m 0644 communico.service /etc/systemd/system/communico.service &&
  systemctl daemon-reload
```

For packaged installs, you can [pin the Admin port](#pin-the-admin-port-for-a-packaged-home-installation)
now. Otherwise, choose it in the wizard. Start Communico:

```sh
systemctl enable --now communico &&
  journalctl -u communico -f
```

On a trusted LAN, open `http://<server-ip>/` and choose **Home server**.
For a dedicated server or LXC, set **Port** next to **Admin UI bind** to
`80` on the final screen. Use the server's LAN address for the bind,
or `0.0.0.0` if all interfaces are restricted to your trusted network.
The service can bind port 80 as the `communico` user. When you finish, the
wizard closes and the Admin UI takes over at **the same URL**. Matrix clients
use a separate listener on `8008`.

The wizard writes `/var/lib/communico/config/communico.toml`. Creating that
file beforehand skips setup. The store and media also live under
`/var/lib/communico` by default. Run `communico --help` for operator commands.
Run them as the service user from that directory with the same overrides.

### Pin the Admin port for a packaged Home installation

To supply port 80 without a manual wizard edit, add this systemd drop-in
**before the first start** using `systemctl edit communico`:

```ini
[Service]
Environment=COMMUNICO_ADMIN_HTTP_PORT=80
```

This is a persistent override. It takes precedence over both the wizard
and TOML on every start. To change it, edit the service override and restart
Communico. Removing it restores the port saved in TOML. For an editable
choice, use the wizard alone. Keep existing units, overrides and saved ports
when upgrading.

## Docker and Podman

On Windows or macOS, install and start [Docker Desktop](https://docs.docker.com/desktop/).
On Windows, use Linux containers (the default).

Save [docker-compose.home.yml](https://raw.githubusercontent.com/thrudhame/communico/main/deploy/docker/docker-compose.home.yml)
in a new folder. Open a terminal in that folder. If you already have the
repository, open a terminal in `deploy/docker` instead.

Home setup listens on port `80` **inside the container** by default. You
choose the host port. The supplied Compose file already publishes `8008`
and `8009`, so choose a different host port for setup and Admin.
Start a Home server with a persistent volume:

```sh
docker compose -p communico-home -f docker-compose.home.yml up -d
```

Use `podman compose` for Podman. The supplied mapping is `8080:80` on host
loopback. Open `http://127.0.0.1:8080/`. On the final setup screen, choose
`0.0.0.0` and port `80` inside the container. In v0.2.0, the Admin UI preserves
the browser origin and opens at the same host URL, including `:8080`. To use
`http://127.0.0.1/` instead, put `SETUP_HOST_PORT=80` in a file named `.env`
next to `docker-compose.home.yml` before starting Compose.

See the [Docker and Podman guide](../deploy/docker/README.md#home) for
custom mappings, remote access, Facade enrollment and volume ownership.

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
