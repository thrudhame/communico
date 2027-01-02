# Administering Communico

## Admin UI

The [Linux release](INSTALL.md#linux-service) includes the browser console.
If building from source, run `deno task build:web` from the repository root.
The Home wizard saves the Admin UI address. If you chose port `80` on a
dedicated server, return to `http://<server-ip>/`. For containers, use the
[published host port](../deploy/docker/README.md#home).

For an existing Home installation, this example in `communico.toml` uses
loopback port `8009` for a local reverse proxy. Use your configured port.
An [environment override](INSTALL.md#pin-the-admin-port-for-a-packaged-home-installation)
takes precedence over the file.

```toml
[admin]
users = ["@alice:example.com"]

[admin.http]
bind = "127.0.0.1"
port = 8009
```

In this example, open `http://127.0.0.1:8009/` and sign in as `alice` or
`@alice:example.com` with the existing local Matrix account's password.
Only accounts listed in `[admin] users` can sign in. Select your name to see
when each Admin session was last used and when it expires. You can end another
session after confirmation or sign out of this browser. Neither action signs
you out of your Matrix devices.

For remote access, put the loopback listener behind a
TLS reverse proxy; see [Admin HTTP API](API-ADMIN.md) for origin settings.

Communico watches `communico.toml`.
[Live settings](screenshots/admin-settings-live.webp) apply when the file
changes, including when saved through the UI. Settings marked Restart are saved
for the next start. The UI refreshes as the server reports changes.

Headless and swarm nodes can leave `[admin.http].bind` empty (the default) and
omit the web build. The private `admin.sock` remains available. A configured
listener without `web/dist/` serves the Admin HTTP API without the browser UI.

## Facade connections

**Overview** and **Facade & TLS > Status** count the paired Facades that
Home can reach, for example "2 of 3 connected to Home". The third Facade
can still serve public traffic. **Live** in the top bar refers to your
browser's event connection to Admin.

| Reading      | What to check                                                                                                                                                                                                   |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connected    | Home has recent authenticated contact. **Catching up** means known journal records still await acknowledgement or application.                                                                                  |
| Lost contact | Home had contact and the link failed. Check the last successful exchange, network path and Facade service. Check public HTTPS separately.                                                                       |
| Unknown      | Home may be waiting for first contact, or the last reading expired. If Admin is offline or the refresh failed, the dated count is historical. Retry or wait for the connection and automatic refresh to return. |
| Not reported | Home lacks evidence for that reading. An older Facade may omit disk or version while the link works. A missing backlog is not zero.                                                                             |

Open a row for **Replication**. Outbound counts records Home published
whose application the Facade has yet to acknowledge. Inbound counts records
Home received but has yet to apply. **None pending** covers known streams
only. Use the Replication tab for individual streams and Conflicts to look
up conflicting operations. The duplicate transaction count belongs to that
pairing. A peer link reported by A about B says nothing about B's view of A.
Check each observation time: free disk is space available to the service on
the Facade's store volume, not its configured storage budget.

**Pair a facade** starts enrollment. For a pending enrollment, paste the Home
code into the Facade wizard. During **Granting access**, Home is waiting for
the Facade to confirm. Restart Home if prompted. These entries and revoked
pairings are outside the count. When revoking, check the pairing ID in the
confirmation, especially if a [replacement](FACADE.md#active-active-fleets)
uses the same name. A replacement starts with its own readings.

**Shared TLS** shows managed renewal and key rotation. Confirming **Rotate
key** stages a shared key. Check certificate delivery and expiry in each
Facade's row. A delivery acknowledgement does not test the public listener.
With managed TLS off, external TLS is unknown. A TLS read failure leaves the
Home link readings available.

## Backups

Open **Admin > Backups** to manage automated encrypted server backups. The
screen protects the server installation; it does not replace each user's own
encrypted chat history recovery key. See [Backup and restore](BACKUP.md) for
recovery procedures and the offline CLI.

### Recovery kit and backup contents

Choose **Create recovery kit** before adding a destination. Setup and rotation
require HTTPS or loopback HTTP. The browser generates the private identity
locally, downloads `communico-recovery-kit.txt`, and asks you to reopen that
file to decrypt a challenge. Only the public recipient and decrypted challenge
response reach the server. Store the kit offline and separate from the server
and its repositories. **Replace recovery kit** starts a new epoch; keep each
previous kit for as long as you need to inspect or restore retained or pinned
points from that epoch. The summary shows the
active status, epoch, and recipient fingerprint, plus a printable non-secret
checklist.

Managed HTTPS certificates and ACME keys are excluded by default. Enable
**Include managed HTTPS certificates and ACME keys** only when you want new
recovery points to contain them. Existing points are unchanged. Anyone holding
both the kit and such a repository can decrypt the server's serving TLS private
keys.

### Destinations, schedules, and verification

**Add destination** supports local paths, mounted SMB or NFS shares,
[Backblaze B2](BACKUP.md#backblaze-b2), other S3-compatible storage, SFTP,
and WebDAV. SMB and NFS shares must be mounted
before saving; the form does not mount them. Each destination has its own
enable/pause state, interval/daily/weekly schedule and time zone, retention
buckets, and optional storage budget. Schedule presets include every 15
minutes. Editing a connection resets that destination's local timeline but does
not erase the old repository.

Destination cards show the last protected cut, next run, repository space,
budget, and health. **Back up now** runs independently of the schedule.
**Test read-only** and **Test writer** check access without changing the backup
configuration. **Verify storage** checks encrypted objects. **Practice
restore** additionally reconstructs and verifies a selected point with the
saved recovery kit; this sensitive operation also requires trusted transport.

The **Recovery timeline** lists protected cuts rather than upload completion
times. Badges distinguish uploaded, storage-checked, restore-tested, and pinned
points. Pinning protects a point from routine retention. Select two points and
choose **Compare selected points** to see room, account, media, configuration,
and byte deltas. The retention preview shows what the current policy would keep
or retire and whether the protected points exceed the budget.

### Notifications and destructive actions

Alerts can use Admin notifications, a Matrix room, a webhook, or ntfy. An
external heartbeat supports missed-backup monitoring, and protection is stale
after 24 hours by default. Saving replaces the channel list. Saved bearer
tokens are never displayed; enter a token to set one or leave it blank for
none. Use **Send Test Notification** to check delivery through a destination.

The danger zone separates two operations. **Remove connection (keeps backups)**
stops using the destination but retains every repository object and recovery
point, so it can be reconnected later. **Erase repository** permanently deletes
the destination's backup objects and recovery points but leaves the connection
configured. Erasure requires typing the exact destination ID.

## Configuration and request limits

Configuration uses [`defaults/communico.toml`](../defaults/communico.toml), an optional
`config/communico.toml` overlay and `COMMUNICO_*` environment overrides.
`deno task config` prints the merged settings; it does not initialize storage.
The shipped defaults file is required even with a complete environment. Every
numeric setting has explicit safe-integer bounds; durations are checked after
unit conversion, including the signed 32-bit limit for timer delays. Invalid
settings fail startup rather than wrapping a timer or rounding a value.

Non-upload request bodies are limited before JSON parsing to 12.5 MiB by
`server.maxrequestbytes` (`COMMUNICO_SERVER_MAXREQUESTBYTES`). Operators can
override the positive byte limit through the same configuration layers.
Oversized requests return HTTP 413 `M_TOO_LARGE`. Media uploads retain the
separate `media.maxbytes` limit. Report reasons have no separate field cap.

## Operator tools

The tools require the server to be running with the same configuration. They
use HTTP/JSON over its private Unix socket, never open store files and never
load the native library. The admin API is separate from the public listeners.

`[admin] socket` (or `COMMUNICO_ADMIN_SOCKET`) overrides the socket path. The
default empty value resolves to `admin.sock` beside the store root, for example
`/srv/communico/admin.sock` for `/srv/communico/store`. Its parent must exist and
belong to the server user; the socket is created mode 0600 and removed on clean
shutdown. Run tools as that same user.

| # | Task                                 | Operations                                                                                                              |
| - | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| 1 | `deno task federation-block -- ...`  | `add <glob> [--note <text>]`, `remove <glob>`, `list`                                                                   |
| 2 | `deno task federation-peer -- ...`   | `add`, `remove`, `list`, `pending`, `approve`, `reject [--block]`; invoke without arguments for full grammar            |
| 3 | `deno task federation-key -- ...`    | `list [<name>]`, `forget <name>`, `accept <name>`                                                                       |
| 4 | `deno task federation-outbox -- ...` | `list [<destination>]`, `retry <destination>`, `prune <destination>`, `resume <destination> <txnId> <digest> <attempt>` |
| 5 | `deno task federation-cert`          | Write the configured certificate/key from the tenant identity; refuse existing outputs                                  |
| 6 | `deno task rooms -- ...`             | `list [--purgeable]`, `purge [--older-than <ms>]`, `drop <roomId>`                                                      |
| 7 | `deno task backup -- <destination>`  | Publish a whole-server bundle through the running owner; see [Backup and restore](BACKUP.md)                            |

The shared launcher grants read/env access, write access to the socket, and
`--allow-net=unix:<config-resolved-absolute-socket-path>`, which Deno requires
even for local IPC. It grants no TCP/DNS access or FFI permission. Socket paths
containing commas or newlines cannot be represented by this Deno permission
allowlist and are rejected before launching a tool.

For initial certificate generation, start with federation disabled, run
`deno task federation-cert`, then restart with federation enabled. A generated
certificate takes effect on the next start. The private key is mode 0600.

Room listings show `stay <id>` or `archived`. Outbox listings use composite
`#<room>:<pos>` PDU ids and composite reject-invite ids, with in-flight transaction
ids shown only while the running sender owns the request. PDU expiry is derived
from its queued timestamp and configured lifespan; reject-invite jobs have no
expiry in the current core. CLI punctuation uses ASCII.

For a Commons refusal, `federation-outbox list` also shows the transaction ID,
digest, attempt and resume availability, including EDU-only destinations.
After repairing the cause, copy those exact coordinates into
`deno task federation-outbox -- resume <destination> <txnId> <digest> <attempt>`.
It queues durable permission, not a delivery; generic retry/prune do not grant
it. Upgrade the Worker before Home so the refusal exposes a numbered attempt.
Legacy unnumbered refusals remain unavailable until reconciliation learns the
number by read only. A new refusal needs a new approval. See
[Commons refusal recovery](COMMONS.md#explicit-refusal-recovery); live Home
composition/reconciliation scheduling remains increment E.

## Content reports

Authenticated clients can report events in rooms they are currently joined to,
rooms without joining them, and local users without sharing a room. Event reports
accept optional `reason` and integer `score`; room/user reports require a string
`reason` (empty is allowed). Unknown/nonlocal user reports return success without
revealing whether an account exists. Reports do not automatically redact, ban or
send anything to other servers, and never copy event content or decrypt messages.

Reports are durable server data, available in the Admin UI or through the private
admin socket:

```sh
curl --unix-socket /srv/communico/admin.sock -H 'Content-Type: application/json' \
  -d '{"status":"open","limit":100}' http://localhost/v1/reports/list
curl --unix-socket /srv/communico/admin.sock -H 'Content-Type: application/json' \
  -d '{"id":1,"resolution":"Reviewed"}' http://localhost/v1/reports/resolve
```

List accepts `kind` (`event`, `room`, `user`), `status` (`open`, `resolved`),
`limit` (1-1000) and `from` (the prior page's numeric `next`). With no filters it
lists all reports, oldest first. Resolution is idempotent: the first resolution
and its timestamp are retained. Reports are not deleted on resolution.

## Server lifecycle

SIGTERM and SIGINT stop admission on all listeners. Admitted handlers and
response bodies have `[server] shutdowngraceseconds` (default 10) to finish.
New requests receive 503 or a refused connection. At the deadline remaining
transports are aborted and their per-listener counts are logged. The store
closes after the listeners. A clean drain exits 0; forced aborts exit non-zero.
Admin socket paths are limited to 107 UTF-8 bytes after absolute resolution.

Unhandled promise rejections are fatal. The server logs
`fatal: unhandled rejection` and the reason/stack, immediately stops serving,
and allows at most two seconds for store cleanup before exiting non-zero.
A second unhandled rejection exits immediately. Run the server under a
supervisor that restarts failed processes, for example:

```ini
[Unit]
Description=Communico Matrix homeserver
After=network.target

[Service]
User=communico
WorkingDirectory=/srv/communico
ExecStart=/usr/bin/deno task start
Restart=on-failure
RestartSec=2
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
```
