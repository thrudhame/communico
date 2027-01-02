# Changelog

## [0.2.2] - 2027-01-02

### Fix

- **Backup recovery:** Setup and the recovery CLI now default to the newest
  retained backup. Setup lists only retained points, and both reject retired
  points even if a hold still protects their files (`bffd7e31`).
- **Facade status refresh:** Slow Facade and TLS status requests now finish
  and update Admin even when another heartbeat arrives (`b7f1650a`).

### Feature

- **Facade fleet monitoring:** **Overview** shows how many paired Facades
  are connected to Home. Open a node in **Facade & TLS > Status** to check
  its last contact, replication backlog in both directions, peer links,
  free disk space, running version and certificate delivery (`7d92a8de`).

## [0.2.1] - 2027-01-01

### Fix

- **Backblaze B2 setup and automatic encrypted backups:** Find buckets with
  your application key in **Admin > Backups** or **Restore from backup**.
  Communico now checks B2 file versions and reads back each upload by version
  ID, so B2's lack of conditional PUT support no longer blocks backups. Use
  a dedicated folder per writer. Other S3 endpoints still require conditional
  writes (`ce848f35`, `23ccb63e`, `e833b62f`).
- **Room sync:** Fixes sticky event delivery after leaving and rejoining a
  room, includes local Facade events and respects ignored senders
  (`a3b363bf`, `3ea3c908`, `c234cf8b`).

### Feature

- **Guided Home setup and Admin:** Review your domain and first account
  before starting Home. The Overview checklist guides you through saving a
  recovery kit, testing storage and checking your first backup.
  View and end other Admin sessions without signing out Matrix devices
  (`ce848f35`, `23ccb63e`).
- **Multiple Facades:** Pair 2-5 active F2 Facades with one Home. Peers
  exchange updates directly, Home coordinates managed HTTPS across multiple
  DNS addresses, and outbound federation can switch to a reachable peer.
  Check each node's peer connections and certificate in **Facade & TLS**
  (`f84e84cd`, `d90223af`, `50ee2a40`, `5b2fcdc9`, `7ea3e827`).
- **Session roaming and encryption:** Once session and device data arrive,
  clients can reconnect to another Facade and recover gaps in classic sync.
  Home tracks one-time keys across nodes and reconciles device IDs with
  surviving peers after a restore (`4d1b33dd`, `dbdaa64b`, `29fa81cf`,
  `c48497e2`, `b66677f4`, `a6ad71b3`).
- **Matrix login and calls:** Home issues single-use, two-minute login
  tokens after password verification. Adds MSC4354 sticky events for calls
  and delayed leave events (`8ece13ff`, `250d2357`, `f53979e8`).

### Performance

- **Database setup and incremental sync:** Batches table creation in new
  server and tenant databases. Incremental sync can skip reading unchanged
  rooms with no new sticky events (`42ad3fab`, `c234cf8b`).

### Docs

- **Operator guides:** Adds Home and Facade architecture guides, refreshes
  setup and Admin screenshots, and explains how to restore backups after
  rotating recovery kits (`23b57c8e`, `a13ecf20`, `31c518c9`, `b085b17c`,
  `90783a2b`, `86f98dfe`).

## [0.2.0] - 2026-12-29

### Feature

Adds production automated encrypted incremental backups, guided recovery in
both the Initial Setup wizard and offline CLI, native Turso LML2 log archiving,
and smoother first-run port and state-lookup performance:

- **Native Turso LML2 incremental log archiving:** Adds the native transaction
  log archive observer (`ffi_archive`), live-write-safe `Gate.freezeForCheckpoint`
  base retention, LML2 binary/CRC32C validator, semantic `ArchiveBuildCompat`
  cross-build compatibility checks, zero-read object reuse, and live
  zero-staging incremental capture and offline replay with automatic snapshot
  fallback (`ff98aebd`, `a02fb86d`, `996e4b47`).
- **Automated encrypted backups engine and multi-destination adapters:** Adds
  age X25519 + Ed25519 recovery kits with challenge verification, write-once
  local/SMB/NFS repositories with mount-device and symlink containment,
  S3-compatible (SigV4 + conditional puts), WebDAV, and pure-JS SFTP (pinned
  host keys) adapters, per-destination schedules (15-minute minimum, presets,
  custom intervals, DST, backoff), measured-bytes retention and budget
  thinning, authenticated object reuse indexes, storage scrubs, restore drills,
  notifications (Admin, Matrix, webhook, ntfy, missed-heartbeat), and a fair
  multi-destination runtime orchestrator (`9d219656`, `17858df6`, `98c3a8f5`,
  `8bd373af`, `1928e882`, `ded16f62`, `2e083409`).
- **Backup Admin API, Web UI, and opt-in managed HTTPS key toggle:** Adds
  authenticated `/api/v1/backups/*` routes with live `'backups'` WebSocket
  updates, the SolidJS **Admin > Backups** screen with browser-only X25519 kit
  generation, destination cards, timeline comparison, separate remove vs erase
  flows, and an opt-in (default off) toggle for capturing and restoring
  canonical managed HTTPS certificates and ACME keys (`bb3b86f4`, `15491d46`,
  `c4ded2a4`).
- **Guided recovery CLI and Initial Setup Restore:** Adds offline read-only
  inspection, isolated practice restore, cross-process locked fenced
  replacement restore, contiguous multi-chunk reassembly, loopback recovery
  HTTP with one-use bootstrap codes, `communico backup-recover`, and a trusted
  **Restore from backup** flow in Initial Setup before creating a new identity
  (`466fa6d3`, `abc3c52a`).
- **Setup port usability:** Defaults the Setup Wizard Admin UI port to the live
  setup listen port, preserves the browser origin across handoff, and sets
  `0.0.0.0` as the Docker default Admin bind (`4ee5096b`).
- **Faster room state point lookups:** Replaces multi-step `groupKey` lookups
  with a single recursive CTE query (`877228a0`).

### Fix

- **Sync commit ordering and main test reliability:** Fixes sync commit-order
  handling and pre-existing main test failures across the storage and HTTP
  suites (`9c148c70`, `9bafa627`).

### Docs

- **Updated README and installation guides:** Refreshes `README.md` and
  installation docs for browser setup, Proxmox install, Matrix client choices,
  and automated backups (`154a8628`, `e03fa5a5`, `a351245b`, `9e41a630`,
  `f7ef5dab`, `ae07dfe9`, `1b10da6d`).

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
