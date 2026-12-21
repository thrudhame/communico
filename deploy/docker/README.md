# Run Communico with Docker or Podman

The image `ghcr.io/thrudhame/communico:latest` runs either Home or Facade on
Linux amd64 and arm64. Start from this directory with Docker Compose or replace
`docker compose` with `podman compose`.

## Home

```sh
docker compose -p communico-home -f docker-compose.home.yml up -d
```

Open `http://127.0.0.1:8080/` for the Setup Wizard. If the container runs on a
remote host, forward port `8080` over SSH for setup, plus `8009` (Admin UI) and
`8008` (Matrix) if you want direct loopback access afterward. Choose `0.0.0.0`
and port `8009` for the Admin UI bind **inside** the container; the template
publishes it only on the host's loopback. After setup, the Admin UI is at
`http://127.0.0.1:8009/` and Matrix is at `http://127.0.0.1:8008/`. Put a TLS
reverse proxy in front of Matrix for clients outside the host, using the public
HTTPS URL you entered in the wizard. If the runtime does not allow binding port
80 inside the container, start with `SETUP_CONTAINER_PORT=8000`; the host URL
stays the same.

## Facade

```sh
docker compose -p communico-facade -f docker-compose.facade.yml up -d
```

Open `http://127.0.0.1:8080/` (or use SSH forwarding) and follow the Facade
enrollment steps. Leave the pinned Home-to-Facade link on `8443` for this
template. If you run both Compose stacks on the same host, set
`FACADE_HTTP_PORT` to a free host port (for example `8081`) and open
`http://127.0.0.1:8081/` instead, since Home's Compose mapping keeps port `8080`
published while the Home container is running.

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
