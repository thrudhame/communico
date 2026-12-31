# Facade Architecture

This document describes how Communico's **Facade** (`server.role = "facade"`) works at an architectural level, including how it connects to your Home server and what happens when that link is interrupted. For operator commands and managed HTTPS setup, see [docs/FACADE.md](FACADE.md). For the Home side, see [Home Server Architecture](HOME_ARCHITECTURE.md).

## Role and mental model

The Facade is an internet-facing companion node (the "buoy" to Home's "lighthouse") running the same `communico` binary with `server.role = "facade"` and its own independent local store.

Its job is to make your Matrix homeserver reachable on the public internet -- for mobile clients away from home and for federated Matrix servers -- without opening inbound ports on your home router or exposing your home IP address. Home remains the master authority; the Facade is a replaceable public edge node that holds replicated state and queues inbound work.

## Active-active mesh

With 2-5 facades the lexically smaller node ID initiates each pair's
bidirectional exchange, at most 10 links. These run even while Home is
reachable. The same mTLS listener checks the current Home-signed roster
for `/_communico/peer/v1/` and the enrolled Home pin for `/_communico/link/v1/`.
Peer authorization never grants enrollment, key signing or TLS custody.
Each hello exchanges signed rosters. A higher verified revision retires
obsolete links even if only one survivor heard from Home.

Peers export their own room steps, session and device facts, public keys,
to-device operations, exact receipts and domain registers. Media is fetched
on demand from the issuing node. Link cursors are local to a pair; logical
identity follows the origin and incarnation. Home and direct arrivals use
the same semantic owners. A mid-send crash can still cause duplicate sends
when a client retries before the original transaction reaches another node.

Managed HTTPS supports multiple A records with stateless HTTP-01 at each
facade. This offers alternative IP paths, not protection against domain or
SNI blocking. Each additional replica increases the compromise blast radius.

## Network listeners

A Facade keeps public Matrix traffic strictly separate from its private link to Home:

| Listener                                 | Default                            | Purpose                                                                                                                                                               |
| ---------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public Matrix HTTPS                      | `443` (and `8448` if federated)    | Public Client-Server and Federation Matrix traffic, served either by built-in managed ACME HTTPS (`facade.acme = "production"`) or behind a manual TLS reverse proxy. |
| ACME HTTP-01 challenge                   | `80` (managed TLS only)            | Serves Let's Encrypt HTTP-01 validation challenges only -- never Matrix routes or admin endpoints.                                                                    |
| Private links (`facade.linkport`)        | `8449`                             | Certificate-pinned mTLS with separate Home and peer routes. Uses its own DNS name and certificate identity, independent of public HTTPS and Matrix signing keys.      |
| Local Admin Unix socket (`admin.socket`) | `admin.sock` beside the store root | Local operator inspection (pairing status, replication lag, storage budget, managed TLS status, conflict recovery).                                                   |

## How the Home-to-Facade connection works

The connection between Home and the Facade splits **wake notifications** from **data transfer**:

- **Home always initiates**: Home opens every connection outbound to the Facade's mTLS link port (`/_communico/link/v1/`). The Facade never connects back to Home.
- **Always-on wake channel (default)**: With `facade.notify = "websocket"` (default) or `"sse"`, Home holds a persistent outbound mTLS WebSocket (or SSE stream) to the Facade. When public client writes or federated traffic arrive on the Facade, the Facade pushes a lightweight wake notice naming which streams changed. If the socket drops, Home reconnects with exponential backoff (`facade.reconnectmaxseconds`, default `10s`) and never assumes notices were not missed.
- **Discrete HTTPS data exchange**: Actual replication (`hello`, `push`, `pull`, `ack`, live activity, media copy/wants, and managed TLS exchange) runs as discrete mTLS HTTPS requests whenever a notice arrives, Home has local changes to push, or the periodic fallback timer (`facade.pollseconds`, default `5s`) fires.
- **Pure-poll option**: Setting `facade.notify = "poll"` disables the persistent WebSocket/SSE channel completely. Home checks in only on the `pollseconds` interval and immediately whenever Home itself writes new data.

## Journal-based replication

Replication does not rely on live RPC forwarding. Instead, Home and the Facade exchange **durable, sequence-numbered journal streams**:

- Each domain (rooms, account/session authority, devices and E2EE keys, to-device messages, membership operations, public directory, control/signing keys, and roaming cuts) has its own stream with independent received and applied acknowledgements.
- A stalled or slow domain only holds its own apply cut; unrelated streams and `hello` reconciliation continue independently.
- On every reconnect, both sides compare durable stream heads via `hello` and replay only missing sequence ranges, so transient disconnects never lose or duplicate state.

## Capability phases: F1 and F2

A Facade enables public Matrix routes incrementally by configured phase (`facade.phase`) and stream readiness:

- **F1 (Public discovery and federation edge)**:
  - Serves `/.well-known/matrix/*`, `/_matrix/client/versions`, `/_matrix/federation/v1/version`, and `/_matrix/key/v2/*` server key documents.
  - Serves public directory, profiles, device/key queries, and replicated room history reads for remote servers.
  - Accepts inbound federation transactions (`PUT /_matrix/federation/v1/send/*`) into a durable **mailbox** for Home to drain and ingest.
  - Client login and interactive room writes remain on Home.
- **F2 (Full public client edge)**:
  - Adds client login, token refresh, logout, Sync v3, Simplified Sliding Sync, E2EE device/key/to-device coordination, room reads/writes, push notifications, and delayed/sticky events.
  - Supports **LAN/public roaming** when paired with Home's managed LAN HTTPS listener and once the account is selected and completes roaming bootstrap: a device signed in under your public hostname switches seamlessly between Home on Wi-Fi and the Facade on mobile data (token refresh stays tied to the issuing ingress). Check roaming readiness before enabling LAN DNS overrides; see [LAN HTTPS and roaming](FACADE.md#lan-https-and-roaming).

## Offline and degraded behavior

Because both sides keep durable local state, a Home or internet outage does not take the Facade offline:

- **Inbound federation**: Remote server transactions continue landing in the Facade's durable **mailbox** (subject to configured size/age limits) and drain to Home in order once the link returns.
- **Existing F2 clients (local view)**: Clients already signed in can keep reading replicated rooms and sending ordinary room messages and read receipts. Those durable local writes are recorded in the Facade's restore/local log and overlaid onto reads (`local-cut`) so Sync v3 and Sliding Sync immediately reflect them. Typing indicators continue to work in memory (process-local, ephemeral, and not persisted to the local log).
- **Auth staleness policy**: While Home is unreachable, the Facade honors its last applied auth cut according to `facade.allowstaleauth` (default `true`) and `facade.authmaxstalehours` (default `0`, meaning no age limit for the duration of a partition). Set a positive `facade.authmaxstalehours` to bound how long offline auth stays valid. Revocations made on Home during a partition take effect once the link reconciles.
- **Operations requiring Home**: Actions that require authoritative coordination (room creation, membership changes, redactions, or cross-partition account changes) fail explicitly with a retryable error rather than splitting truth.
- **Automatic catch-up**: When Home reconnects, journal reconciliation pulls queued writes and mailbox entries back to Home, resolves any conflicts explicitly (recoverable via admin tools), and resumes normal replication.

## Media and storage budgets

Facades often run on small cloud VPS instances, so disk usage is managed explicitly:

- **Home stays the archive**: Client uploads accepted on the Facade are copied back to Home (`media-copy`). When a client requests an older original the Facade does not hold, the Facade registers a want (`media-wants`) and Home delivers it over the link.
- **Configurable storage cap**: `facade.storagebudgetbytes` sets a software cap on aggregate store usage (`-1` defaults to 99% per filesystem; `0` disables the software cap). Cold startup may temporarily exceed an explicit cap when opening and recovering the store if the filesystem has room.

## Trust and security boundaries

- **Explicit pairing**: Enrollment uses a protected one-time out-of-band pairing bundle and certificate-pinned mTLS. Role, server name, and node ID are permanently bound to the Facade's store.
- **Signing key custody and compromise limits**: Home keeps the master Matrix signing key and co-signs key documents for the Facade (with an optional offline validity horizon via `facade.maxofflinedays`). The Facade cannot mint new signing keys on its own, but it does hold its own active Matrix signing key with authority for the server name. If a Facade is compromised, an attacker can abuse that key and retirement cannot force remote servers to reject cached keys or forged backdated events; see [Facade signing-key retirement](FACADE.md#facade-signing-key-retirement) for the retirement and replacement procedure.
- **Managed HTTPS isolation**: When `facade.acme` is enabled, Home generates and owns the serving HTTPS key and sends a copy to the Facade over the mTLS link; the Facade runs ACME HTTP-01 and returns the issued certificate chain (Home cannot recover a lost serving key from the Facade). A compromised Facade exposes its cached data, its own Matrix signing key, and its copy of the HTTPS key (not Home's master Matrix signing key), so you must revoke its pairing, retire its signing key, rotate the HTTPS key, and arrange CA revocation as appropriate.
