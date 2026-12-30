# Home Server Architecture

This document describes how Communico's **Home** server (`server.role = "home"`) works at an architectural level. For low-level storage internals and source pointers, see [HOW-IT-WORKS.md](../HOW-IT-WORKS.md). For pairing a public companion node, see [Facade Architecture](FACADE_ARCHITECTURE.md).

## Role and mental model

Home is the **authoritative source of truth** for your Matrix homeserver. It owns:

- Your Matrix server identity and master Ed25519 signing keys.
- User accounts, passwords, sessions, devices, and E2EE key state.
- Room history, DAG validation, state resolution, and membership stays.
- Permanent media originals and automated encrypted backups.

Home is designed to run as a single self-contained process with an embedded database on a machine you control (a home server, mini PC, NAS, or homelab LXC). It works in two modes:

- **Standalone**: Serves Matrix clients on your LAN (or directly over HTTPS on the internet) with no companion node.
- **Paired with a Facade**: Stays behind your home router with no inbound ports open, initiating an outbound mTLS link to a public Facade that handles internet-facing traffic.

## Network listeners and surfaces

Home separates Matrix traffic, local administration, and optional LAN HTTPS:

| Surface                                    | Default                                | Purpose                                                                                                                                                         |
| ------------------------------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Matrix HTTP (`server.port`)                | `8008`                                 | Matrix Client-Server API (Sync v3, Sliding Sync, media, discovery, and optional direct federation behind a reverse proxy).                                      |
| Federation TLS (`federation.port`)         | `8448`                                 | Optional standalone Matrix federation listener when federation is enabled without a Facade or reverse proxy.                                                    |
| LAN HTTPS (`lanhttps.bind` / `port`)       | off / `443`                            | Optional LAN-only HTTPS listener using the managed certificate pulled from a paired Facade, enabling seamless roaming under your public hostname on home Wi-Fi. |
| Admin Unix socket (`admin.socket`)         | `admin.sock` beside the store root     | Private local operator API for CLI tools (backups, federation peers, facade pairing, TLS status).                                                               |
| Admin HTTP UI (`admin.http.bind` / `port`) | off / `8009` (`8000` via setup wizard) | Browser-based Admin UI and first-run Setup Wizard (plaintext HTTP meant for `127.0.0.1`, a trusted LAN, or behind a TLS reverse proxy).                         |

## Storage layout

Communico requires no external database server. One store directory holds embedded SQLite-compatible databases (backed by the native Turso storage engine) split by ownership boundary:

- **`rooms/<hash>/data.db`** (one database per room): Validated PDUs, DAG edges (`prev_events` / `auth_events`), state-resolution snapshots and deltas, participation stays, timeline segments, and active sticky events.
- **`tenants/<hash>/data.db`** (one per configured server name): Server signing identity, accounts, access/refresh/login tokens, devices, E2EE one-time keys and cross-signing keys, account data, filters, pushers, and delayed events.
- **`server/data.db`** (cross-room server state): Global publication feed, sync projections and notification counts, federation peers/blocks/outbox, facade pairing registry, and replication journals.
- **Media root (`media.root`)**: Permanent local uploads plus an optional size-bounded cache for remote media (`media.cache.maxbytes` and `media.cache.remote.maxbytes` both default to `0`, meaning unlimited until configured), tracked by metadata in the store.

A store's role (`home` or `facade`) and server name are bound durably at startup so a config change can never accidentally repurpose an existing database.

## Request, write, and sync flow

- **Serialized writes**: Room writes acquire a per-room lock, validate against the Matrix room version rulebook (versions 3-12), sign and persist the PDU, update the room's resolved state and frontier, and append a sequence entry to the cross-room server feed.
- **Lock-free reads**: Sync v3, Simplified Sliding Sync, and room pagination read from captured consistent sequence cuts without holding write transactions. Long-polling clients sleep on lightweight in-memory wake notifications and wake as soon as a relevant stream advances.
- **State vs timeline separation**: Event history ("what was the state at event X?") and live sync delivery ("what is the state at cut N?") are answered independently using cached state groups rather than re-resolving from scratch.

## Federation and privacy boundaries

- **Federation defaults**: The shipped configuration (`defaults/communico.toml`) sets `federation.enabled = true` and `federation.mode = "open"`. The Home setup wizard turns federation off by default (`federation.enabled = false`) for private family or team servers; if configuring manually, set `federation.enabled = false` to disable external server traffic.
- **When enabled**: Home signs and delivers outbound federation transactions via a durable outbox (directly or coordinated through a paired Facade) and verifies inbound PDUs, signatures, auth chains, and missing-event backfill before accepting them into room state.
- **Encryption by default**: Newly created rooms default to end-to-end encryption. Devices hold message decryption keys; Home still observes room metadata (membership, room names, timestamps, event counts) as required by Matrix.

## Connection to a paired Facade

When paired with a Facade, Home owns the connection lifecycle:

- **Outbound only**: Home initiates every connection to the Facade's dedicated mTLS link port (`/_communico/link/v1/`). You never open inbound ports on your home router.
- **Wake channel vs data**: By default (`facade.notify = "websocket"`), Home holds an always-on mTLS WebSocket (or `sse`) for immediate wake hints, while actual replication (`hello`, `push`, `pull`, `ack`, live activity, media transfer, managed TLS sync) runs over discrete mTLS HTTPS requests. Setting `facade.notify = "poll"` removes the persistent socket and uses periodic/on-demand HTTPS only.
- **Offline resilience**: If the internet or Facade goes down, Home continues serving local clients normally. Outbound changes accumulate in Home's durable replication journal and reconcile automatically when the link comes back.

See [Facade Architecture](FACADE_ARCHITECTURE.md) for the full link protocol, F1/F2 phases, and degraded behavior on the Facade side.

## Backups and recovery

Home provides two backup paths (see [docs/BACKUP.md](BACKUP.md)):

- **Automated encrypted backups (Admin > Backups / Admin API)**:
  - **Zero-staging incremental capture**: Captures consistent store cuts and incremental log-archive updates without duplicating the whole database to temporary disk.
  - **Encryption and custody**: Archives are encrypted with `age` (X25519/Ed25519 recovery kit) before upload. Managed HTTPS certificates and ACME keys are excluded by default and only included when explicitly opted in (`includeManagedHttpsKeys`).
  - **Destinations and verification**: Supports local folders, SMB/NFS mounts, S3-compatible object storage, SFTP, and WebDAV on schedules as frequent as every 15 minutes, with retention pruning, integrity checks, restore drills, and notifications.
  - **Guided restore**: A new machine can restore directly from the first-run Setup Wizard (**Restore from backup**) or the offline recovery CLI (`tools/backup-recover.ts`).
- **Legacy one-shot CLI backups (`communico backup`)**: Writes a format-1 bundle containing signing private keys and password hashes with `backup.encrypt = false` by default. Enable `backup.encrypt = true` (OpenPGP) or protect storage carefully if using the legacy path; see [docs/BACKUP.md](BACKUP.md) for the legacy procedure.
