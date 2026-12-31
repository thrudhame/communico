# Run Communico with Docker or Podman

The image `ghcr.io/thrudhame/communico:latest` runs either Home or Facade on
Linux amd64 and arm64. Start from this directory with Docker Compose or replace
`docker compose` with `podman compose`.

## Home

```sh
docker compose -p communico-home -f docker-compose.home.yml up -d
```

The wizard listens on port `80` inside the container by default. Publish it
on a free host port. The supplied Compose file already publishes `8008`
and `8009`, so choose a different port for setup and Admin. It uses `8080`
on loopback by default, which also works with rootless Podman.

1. Open `http://127.0.0.1:8080/` and choose **Home server**.
2. Open **Advanced settings** (**Essential settings** in v0.2.0).
   Set **Admin UI bind** to `0.0.0.0` and **Port**
   to `80` (the container port). The host mapping keeps access local.
3. Click **Finish & start server**. In v0.2.0, the Admin UI preserves the
   browser origin and opens at the same host URL, including `:8080`.

### Choose a host port

Before starting Compose, set `SETUP_HOST_PORT` in a file named `.env`
in the same folder as `docker-compose.home.yml`.
Keep that setting when recreating the container. With `docker run` or
`podman run`, use `-p` followed by a mapping below for setup and Admin.
Add `-p 127.0.0.1:8008:8008` to publish Matrix separately.

| # | `SETUP_HOST_PORT`         | Host IP:host port:container port | Setup and Admin URL       |
| - | ------------------------- | -------------------------------- | ------------------------- |
| 1 | `8080` (template default) | `127.0.0.1:8080:80`              | `http://127.0.0.1:8080/`  |
| 2 | `80`                      | `127.0.0.1:80:80`                | `http://127.0.0.1/`       |
| 3 | `12345`                   | `127.0.0.1:12345:80`             | `http://127.0.0.1:12345/` |

If the runtime restricts binding port `80` **inside** the container, set
`SETUP_CONTAINER_PORT=8000` in `.env` and choose `8000` in the wizard too.
The host URL stays the same. The template also publishes `8009` for Home
installations already using that Admin port. Keep your existing mappings
and saved settings when upgrading.

For a remote host, forward the published port over SSH, for example
`ssh -N -L 8080:127.0.0.1:8080 user@server`. Use the same tunnel for setup
and Admin. Matrix runs separately at `http://127.0.0.1:8008/` on the host.
For external clients, put a TLS reverse proxy in front of Matrix using the
public HTTPS URL you entered in the wizard.

## Facade

```sh
docker compose -p communico-facade -f docker-compose.facade.yml up -d
```

Open `http://127.0.0.1:8080/` (or use SSH forwarding) and follow the Facade
enrollment steps. Leave the pinned Home-to-Facade link on `8443` for this
template. If Home already uses host port `8080`, set
`FACADE_HTTP_PORT` to a free host port (for example `8081`) and open
`http://127.0.0.1:8081/` instead. For managed TLS on the same host, leave
host port `80` available for Facade.

If using managed TLS, after enrollment set `FACADE_HTTP_BIND=0.0.0.0` and
`FACADE_HTTP_PORT=80` in your Compose `.env` and repeat `up -d`. Public
traffic must reach ports 80 (ACME) and 443 (HTTPS), and Home must reach the
link on 8443. Port 8448 is mapped for federation if configured separately.
With managed TLS off, put your own HTTPS proxy in front of the Facade Matrix
listener on container port 8008; add a private mapping if the proxy runs on
the same host rather than on the Compose network.

Rootless Podman may be unable to publish host ports below 1024. For the
Facade template, set `FACADE_HTTPS_PORT=8444` to start on a high host port,
and use host-level forwarding or a reverse proxy for public ports 80/443.

## Data and operator commands

Keep the `communico-data` volume. It contains `/data/communico.toml`, the default
store (`/data/.store`), media (`/data/.media`) and the unpacked native library.
The Compose project names above keep Home and Facade data in separate volumes.
For an SELinux bind mount use `./data:/data:Z`.

The entrypoint drops root to UID/GID `1000:1000` by default. Set `PUID` and
`PGID` in the container environment to use another positive UID/GID. When
changing IDs on existing data, migrate ownership before starting. With
`--user` (or Compose `user:`), give that identity write access to the mount;
the entrypoint runs directly as that user and leaves ownership alone.

Run operator commands as the service user, for example:

```sh
docker compose -p communico-home -f docker-compose.home.yml \
  exec --user 1000:1000 communico communico rooms list
```

The image healthcheck recognizes both the first-run Setup Wizard and the live
Matrix listener. If you change the Matrix port, update its published port in
Compose as well. When building locally with Podman, use `podman build --format
docker .` from the repository root to retain the Dockerfile healthcheck for
direct `podman run` invocations. Both Compose templates set the probe explicitly.
