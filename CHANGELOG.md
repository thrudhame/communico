# Changelog

## [0.1.3] - 2026-12-22

### Fix

Addresses three real-world findings uncovered during the 3-node `v0.1.2` field
test (Home LXC, DigitalOcean Facade, and DigitalOcean Docker Remote Home):

- **Interactive `f2` Facade defaults on wizard pairing:** Home pairing and the
  Buoy Facade Setup Wizard now configure `facade.phase = "f2"`,
  `facade.replicatecredentials = true`, `facade.allowstaleauth = true`, and
  (on Home) `facade.outbound = "facade"` unless explicitly overridden, so newly
  paired facades support login, room writes, E2EE, and Home-outage resilience
  out of the box (`04a827a6`).
- **Unreadable working directory fallback in standalone binaries:** Compiled
  binaries now fall back to embedded defaults, Admin UI assets, Matrix routes,
  and unpacked native Turso storage when `cwd` returns `PermissionDenied` (such
  as `sudo -u communico /usr/local/bin/communico ...` from `/root`)
  (`04a827a6`).
- **Pre-invite room replica readiness:** Home now waits boundedly for
  `directory` and `room:<roomId>` replication to paired facades before sending
  outbound federated invites, preventing `404 scope not found` races on
  immediate remote `make_join` (`04a827a6`).

## [0.1.2] - 2026-12-21

### Fix

Fixes the multi-arch Buildx image export conflict in the tag-driven Docker
publish workflow so both `linux/amd64` and `linux/arm64` OCI images publish to
GHCR alongside the standalone Linux binaries.

- Remove the conflicting `outputs: type=image,oci-mediatypes=false` override in
  `.github/workflows/docker.yml` and disable provenance/SBOM attestations
  explicitly (`6290eec8`).

## [0.1.1] - 2026-12-21

### Feature

This release makes Communico turnkey to install and configure on bare-metal
hosts, Linux containers, Docker/Podman, and DigitalOcean droplets, while
converting 14 runtime tuning knobs from restart-required to live reload.

- **First-run Web Setup Wizard (Home Lighthouse + Facade Buoy):** Automatically
  opens a zero-token browser setup wizard on port 80 (falling back to 8000 if
  unprivileged) when no `communico.toml` exists. Guides Home setup (domain,
  public URL, first admin account with automatic sign-in, disk-space ladder
  media cache cap, encryption and federation toggles) and zero-SSH Facade
  enrollment (auto-generated link mTLS certs, two-copy pairing codes between
  Home's Admin UI and the Facade wizard, permanent closure of Setup Mode, and
  cleaned-up Lighthouse and Buoy logos) (`ae0ce80e`, `6cbe33cd`).
- **Self-run standalone Linux binaries:** Single `communico-linux-x86_64` and
  `communico-linux-arm64` executables embedding `defaults/communico.toml`,
  built `web/dist/` Admin UI and Setup Wizard, Matrix route modules, thumbnail
  worker, unified operator CLI subcommands, and `libturso_ffi.so` (unpacked
  into a private `0700` owner-verified cache), plus systemd service and
  automated GitHub Release publishing with `SHA256SUMS` (`66537ff8`).
- **Unified Docker / Podman OCI images (Home + Facade):** Multi-stage
  `Dockerfile` (`linux/amd64` and `linux/arm64`) with rootless-Podman-safe
  entrypoint, dual Setup/Live healthcheck, Compose templates for both Home and
  Facade, CI smoke tests, and tag-driven GHCR/Docker Hub publishing
  (`63684e1f`).
- **DigitalOcean one-click Facade deployment:** Turnkey cloud-init template
  (`deploy/digitalocean/cloud-init-facade.yaml`), `doctl` droplet launcher,
  DigitalOcean Marketplace 1-Click Packer recipe, and pairing guide
  (`091fa42d`).
- **Live reload for 14 additional runtime settings:** Converted
  `media.thumbnailworkers`, `media.maxvariants`, `store.checkpointlogbytes`,
  `store.maxopenfiles`, `store.idleseconds`, and nine `facade.*` tuning knobs
  (`pollseconds`, `reconnectmaxseconds`, `outbound`, `storagebudgetbytes`,
  `replicatecredentials`, `allowstaleauth`, `authmaxstalehours`,
  `batchmaxbytes`, `batchmaxitems`) from restart-required to live reload
  (`5fec0527`).

## [0.1.0] - 2026-12-20

Initial release of Communico, a self-hosted Matrix homeserver built on Deno and
native Turso SQLite storage (`libturso_ffi.so`).

### Feature

Communico 0.1.0 delivers a complete Matrix v1.1-v1.16 homeserver with native
per-room Turso databases, end-to-end encryption, server-to-server federation,
atomic backup and restore, single-facade roaming with managed LAN HTTPS and
fenced disaster recovery, an optional authenticated Admin HTTP API with live
`communico.toml` reload, and an optional browser Admin UI.

- **Matrix v1.1-v1.16 homeserver core & storage:** Native Turso SQLite store
  with per-room databases, full room rulebook and state resolution, classic
  `/sync` and simplified Sliding Sync (MSC3575), media storage with cache caps
  and thumbnails, URL previews, push notifications, delayed events, content
  reports, and atomic online/OpenPGP backup and offline restore (`32878667`,
  `9fb9b48f`, `bb57ea73`, `a11a21b8`, `de316756`, `03e13d3b`).
- **End-to-end encryption & federation:** Device keys, one-time/fallback key
  pools, cross-signing, key backup, to-device delivery, server-to-server
  federation with peer roster/blocks/pending approvals, server key verification
  and key-change policies, and durable outbox delivery.
- **Single-facade roaming, LAN HTTPS & disaster recovery:** Paired facade edge
  support with same-login roaming across home LAN HTTPS and public facade
  endpoints (managed ACME TLS, roaming access/devices/key-shares/sync-reset/
  to-device), fenced local restore with ordered replay and seal serialization,
  and Matrix hard logout on retired predecessor sessions (`acc4aab8`,
  `1b305182`, `b10fd9ec`, `8e41fa7f`, `97886ff8`, `4daf6823`, `262bc53c`,
  `11af136a`, `ae75ec51`, `a5dce2ce`, `de7347fa`, `bdf92a5a`, `2e35b818`,
  `871cb163`).
- **Optional Admin HTTP API v1 & live `communico.toml` reload:** Dedicated
  home-only `[admin.http]` listener (disabled by default for headless/swarm
  deployments), `[admin] users` Argon2id authentication with separate
  `HttpOnly; SameSite=Strict` cookie or Bearer sessions, strict Origin CSRF
  checks, WebSocket `/api/v1/events` live invalidation (`hello`/`4401`),
  single-source-of-truth `communico.toml` overlay writer with `Deno.watchFs` +
  `SIGHUP` live reload for runtime settings across all 162 leaves (with
  restart-bound settings tracked as restart-required until restart), per-admin
  media-cache warning dismissal, local user/device management, storage stats,
  redacted 1,000-entry log ring, and `docs/API-ADMIN.md` (`41c5e5cc`,
  `79ee76d6`, `313764d8`).
- **Optional Admin UI:** Independent SolidJS 2 + Vite 8 + Plain CSS browser
  console served optionally from `web/dist/` on `[admin.http]` covering
  Sign-in, Overview, live 162-leaf Settings, Users & Matrix devices,
  Federation, Facade & TLS, Rooms, Reports, Admin sessions, and Logs, verified
  with headless Chromium E2E and geometry probes (`770f3b5a`, `f8fb732e`,
  `9e9f2446`, `337ecafb`).
