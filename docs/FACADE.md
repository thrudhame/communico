# Facade and roaming

For a high-level overview of how the Facade connects to Home, replicates data,
and behaves when Home is offline, see
[Facade Architecture](FACADE_ARCHITECTURE.md) and
[Home Server Architecture](HOME_ARCHITECTURE.md).

Start by [pairing a Facade](../deploy/digitalocean/README.md#pair-the-buoy-with-your-home-lighthouse)
and setting up [Matrix discovery](INSTALL.md#matrix-discovery).
For recovery, see [replacing a lost Facade](BACKUP.md#replace-a-lost-f2-facade-with-its-recovery-log).

## Active-active fleets

Pair 2-5 F2 facades to one Home. Give each node its own ID, store, link
hostname and certificate pin. Allow Home and the other facades to reach
TCP 8449. In [Facade & TLS > Status](ADMINISTRATION.md#facade-connections),
open each paired node to check its Home link, directional peer reports,
replication backlog and certificate delivery. Check the dates: cached disk
samples and TLS exchanges can predate the last successful link contact.
Older Facades may omit disk and version; older Home versions can ignore
these optional readings. Check local Facade status during a Home outage.

The always-on `/_communico/peer/v1/` mesh carries locally authored changes
in both directions, including encrypted room events and to-device keys.
Peers learn revocations from newer Home-signed rosters. A partitioned node
cannot learn a revocation until it reconnects. Remove a dead node's DNS
record and revoke its pairing before replacing it.

Multiple addresses can help with IP blocking. They cannot bypass domain or
SNI blocking, force a client to retry, or expire cached DNS answers. More
copies of data and TLS material increase the blast radius of a compromise.
A mid-send crash before replication or a lost reply can leave a gap or a
duplicate on retry. Do not assume exactly-once sends or unlimited offline
one-time key supplies.

## Managed facade HTTPS

After pairing, set `[facade] acme = "production"` on Home and every
facade. Use the same public DNS hostname in `server.name` on both roles and for
public Matrix discovery. For multiple A records, Home coordinates issuance
and every address must serve stateless HTTP-01 on port 80. Check staging
before enabling production. Publish only A/AAAA records that reach a live facade;
if you use CAA, allow `letsencrypt.org`. Selecting production authorizes initial
account registration under [Let's Encrypt's subscriber terms](https://letsencrypt.org/repository/).
A CA request for further user action pauses issuance; it is not accepted on
your behalf. `staging` selects a separate account and untrusted test chain for
deployment checks; it is not a production fallback. `off` (default) preserves
existing listener and manual certificate behavior.

Make TCP 80 on the facade reachable from the public Internet for ACME HTTP-01,
including during renewals. It serves challenges only, not Matrix or admin. Make
TCP 443 reachable for Matrix HTTPS. If federation is enabled, also reserve
`federation.port` (8448 by default) unless it is already 443. Stop anything
already bound to those ports before starting the managed facade. Remove explicit
`federation.cert` and `federation.key` settings **on the managed facade**. Keep
the loopback `server.port` and the separate mTLS `facade.linkport` distinct from
each other and these public binds. Do not run as root to bind low ports. On
Linux with systemd, grant only `CAP_NET_BIND_SERVICE` to the non-root facade
service via `AmbientCapabilities=` and limit its `CapabilityBoundingSet=` to
that capability. Keep the existing link URL, pin and trust configuration
unchanged. A single facade runs ACME itself. Home needs no public listener.

The facade opens public Matrix HTTPS only after enrollment and valid issuance in
the selected mode. Staging can open the same listener with a test chain that
ordinary clients do not trust. A home or CA outage does not remove a valid
certificate for the active binding. At expiry the public HTTPS listener closes
without falling back to plain HTTP; it reopens when a valid replacement is
ready. During renewal, new requests receive a retryable 503 while admitted
requests finish within the configured shutdown grace period. The facade then
rebinds in the same process, with a brief possible connection-refusal window.
Its local service log reports the duration of the 503 period for each
certificate change.

Run these against the respective role's local configuration and Unix socket:

```sh
deno task facade-tls -- status   # home or facade
deno task facade-tls -- rotate   # home only
```

Check the facade's listener, certificate expiry and next renewal separately from
the pairing and home delivery status. `rotate` schedules a new key on home; it
is not an immediate cutover. While an intent is pending, repeating the command
returns the same generation. The facade keeps its current certificate until the
replacement is valid. Home installs the replacement on its next successful pull
and confirms delivery separately. During ordinary renewal, home can be offline:
the facade renews with the key it already holds and home pulls the latest chain
after reconnecting. Home's existing plain HTTP listener is unchanged.

If issuance is rate-limited, check the reported retry time and the
[Let's Encrypt rate limits](https://letsencrypt.org/docs/rate-limits/). Do not
delete the store or repeatedly switch between modes or rotate to retry sooner.
Use staging for bootstrap and reachability checks without using production
quota, then switch both roles to production together. For `userActionRequired`,
follow
[Let's Encrypt's published terms and support workflow](https://letsencrypt.org/repository/).
The service does not accept changed terms automatically or print action URLs or
tokens. After resolving the CA's request, run `deno task facade-tls -- resume`
against the facade's local admin socket. This clears the pause for its selected
environment without changing the account or assenting to new terms. If the CA
still requires action, issuance pauses again. Status includes
`uncertainOrderRetries`, the number of times the facade could not find a prior
order and retried it with the same key. A rotation with an unresolved order
does not delay renewal of the serving key beyond the CA's `Retry-After`.

To leave managed mode, set `facade.acme = "off"` on both roles and
restore explicit manual certificate and key paths on the facade if using its
manual federation listener. Configure the public HTTPS termination as in a
manual setup.

Keep a protected backup of each role's `managed-tls` directory under `store.dir`
at the same cut as that role's database metadata. Stop both roles or take
consistent storage snapshots to avoid racing issuance, rotation or cleanup. Keep
these files separately under operator custody if using the built-in backup
inventory; it does not include this directory. Protect keys and backups with
restrictive permissions. Restore files and metadata together before starting the
roles. A missing home key is not recovered from the facade. A compromised facade
exposes a copy of the shared HTTPS key, not home's Matrix signing keys. Isolate
and replace the compromised facade, rotate the key, and arrange CA revocation as
appropriate; deleting a local key does not revoke a certificate.

## LAN HTTPS and roaming

Home keeps its usual `.home` URL over plain HTTP. To opt in to a separate
LAN-only HTTPS listener, set a concrete RFC1918 IPv4 or ULA IPv6 address in the
home config and leave the facade on production managed TLS:

```toml
[lanhttps]
bind = "192.168.90.2"
port = 443
```

Leave the link on its own DNS name (for example, `link.example.org` when the
public client name is `matrix.example.org`) with its existing certificate and
pin. The link name must still resolve to the facade from home. Only trusted
LAN clients should be allowed to reach the home HTTPS port; do not forward it
on your router. Confirm `lan: "ready"` with `deno task facade-tls -- status`
on home before making a LAN A/AAAA override for the public client name. Keep
external DNS pointing to the facade. Avoid returning an external AAAA record
alongside an internal A override. The LAN listener uses the same public name
and serves only Matrix client, media and client discovery routes.

Home can serve its last valid chain while the link is down; at expiry it
withdraws LAN HTTPS rather than downgrading that session to HTTP. The `.home`
listener remains available. Bring the link back so home can pull the current
chain. To undo the setup, remove the internal DNS override, allow cached DNS
answers to expire, then set `lanhttps.bind = ""` and restart home. Disable the
LAN listener before switching both roles back to manual TLS.

For one opted-in F2 home/facade pair, a device signed in on the public HTTPS
URL can use the same access session on either address after both sides
complete roaming bootstrap for the selected account. Upgrade both sides
before switching DNS. TLS readiness alone is not roaming readiness: verify a
test device's `account/whoami` with the same bearer through each verified
HTTPS address before enabling the LAN override. Keep refresh at the issuing
ingress. A sync may restart once when the ingress changes. During a link
outage, new logins stay local until the link catches up; a logout or block at
one ingress may not take effect at the other until then. Without opt-in or a
compatible completed pair, logins remain local. In a multi-facade fleet,
portable sessions can also move between peers once device and session facts
arrive. A foreign sync position triggers gap recovery. Clients still have
to reconnect to a reachable address.

Set up encryption for a new account on Home over LAN first. Initial
cross-signing identity upload and creation of a key-backup version require
Home. After setup, verify or roam to devices on the facade.

## Facade replication progress

Encrypted key backup is home-owned. F2 facade reads retain selected complete
home version revisions, including their original etags and encrypted sessions;
every backup mutation still requires home ingress, even while home is online.
Reads require a signed backup inventory and the applied domain prefix. Missing
inventory or received-but-unapplied changes are 503, not false missing backups.
Imports never re-run quality selection or allocate versions/etags. Deactivation
cannot restore cleared ciphertext. Changed enrolled versions retain complete
version facts, so replication/storage cost includes that version's ciphertext;
unchanged uploads do not add a fact. Old protected journal facts remain subject
to the deployment's backup/retention protection.

Content reports accepted at either ingress retain immutable node-namespaced
identity and original receive metadata. The home-initiated signed link unions
them without duplicating reports or creating room/sync/federation events. Local
admin pagination numbers are not cross-node identities; `reportId` is. Only
home can resolve a report, including through the private admin socket. Original
home resolution metadata replicates independently and is safe to replay before
its report. Unknown/nonlocal user reports retain the no-disclosure success
response; that response does not imply a stored report or moderation action.

Distributed OpenID credentials retain only digest/expiry facts in the signed
semantic journal. Issuance commits that intent with the credential; imports
preserve its original issuer and expiry, never create client sessions, and
cannot resurrect a deactivated account. Userinfo requires a complete selected
OpenID inventory, independently of password replication or client device
ownership. Missing other-issuer credentials return unavailable until replicated;
known expired credentials remain unknown. Existing home bearers survive bootstrap
unchanged. No bearer is exported.

Distributed stored filters have immutable node/incarnation-namespaced IDs.
Existing home numeric IDs keep their meaning. Filters replicate as protected
per-user semantic facts; a missing foreign ID returns retryable 503 until its
material is held, rather than pretending it is known absent. Filter admission
requires the signed filter inventory and completed received domain prefix.
An older domain bootstrap cannot enable that new scope. Import and retry do
not create account-data news, and deactivation cannot resurrect cleared filters.

### Inspect replication lag

Operators can inspect lag over the private admin Unix socket:

```sh
curl --unix-socket /path/to/admin.sock -H 'Content-Type: application/json' \
  -d '{"scopes":["room:!room:example.org","public:@alice:example.org"]}' \
  http://localhost/v1/facade/replication
```

Omit `scopes` to inspect every retained stream. This read-only operation never
exports, wakes workers, allocates source positions or waits for another node.
It returns identifiers and cuts only, not record bodies, credentials, keys or
session data. It is not mounted on public Matrix listeners.

`sources` reports either role's current local room change heads, current local
OOB membership operation heads, and the home's public-account projection revisions.
Membership sources include the current transport `source` and `incarnation`;
retained foreign/history facts are not local authorship. Each capture is local to its owning database, not a
cross-file atomic snapshot. Snapshot cuts allocated only during export (such
as auth and directory) have no local mutation-head entry. A missing source or
stream is unknown, not zero or ready.

`streams` identifies each cut by `peer`, `direction`, `source`, `incarnation`
and `scope`. Each stage contains the journal `sequence`, `hash` and semantic
`sourceCut` (null when that record type has no scalar source watermark).
On outgoing streams, `published` is the locally journaled export, while
`received` and `applied` are the peer's durable acknowledgments. On incoming
streams, they are local receipt, completed scope publication and journal
application respectively. `published` is null while scope publication is not
ready; `ready` never establishes coverage of a later source mutation.
`declaredCut` is the scope watermark in the incoming applied directory, or null
when not declared. Status retains old incarnations for diagnosis; never compare
cuts across identities or confuse a journal sequence with a semantic source cut.

For `membership:@user:server`, semantic cuts cover current-source operations
through the contiguous journal prefix. Interleaved history never advances that
source counter. Readiness uses the actual journal completion under the active
enrollment, not a room scope or a displayed prejoin row. On a facade, membership
`published` additionally covers only the prefix declared by its applied directory;
the directory's `declaredCut` remains a journal position. Pending membership may
refuse new admission with HTTP 503 and the Matrix `errcode`/`error` JSON object;
receipt is not application. Inspection never changes this admission contract.

To observe a home room mutation on a facade, capture its home `sources` cut
after acceptance, then inspect that exact pairing/source/scope until the
incoming ready publication and application source cuts cover it (and the
directory declaration covers it for directory-gated reads). Later work cannot
enlarge the captured target. Home client acknowledgments do not depend on this
inspection or on an online facade.

For a facade room mutation, capture that facade's local `sources` cut and
observe its exact outgoing source/incarnation/scope at home's incoming applied
cut. Reverse room streams have no home directory declaration. A facade S2S
acknowledgment does not wait for an online home; home-client causality follows
observation through home sync, not the timing of another ingress's response.

The private facade status reports `keyRoster.lastHome` as diagnostic contact
time, not authentication, signing authority or a replication acknowledgment.
Authenticated requests never wait for this diagnostic write. Pending times
coalesce by maximum and drain before orderly shutdown closes storage; a
successful drain persists the exact maximum accepted time. An abrupt crash
can lose queued or uncommitted contact observations, with no fixed count
bound. Persistence failures are reported and make shutdown fail; a failed
writer retains its facts but does not restart on later contacts.

## Facade signing-key retirement

A facade signing key is trusted as a key of the whole Matrix server, not as a
restricted delegation. Home publishes the current key roster with every active
key's signature; facades serve that document unchanged. Retirement removes the
key from `verify_keys` and retains its public key and cutoff in `old_verify_keys`
so historical events remain verifiable. Facades do not renew the roster alone.

Revocation at stock peers is prospective and best-effort. In interoperability
testing, tuwunel 1.8.2 accepted a newer event signed only by a retired facade key
even after refetching the retirement document; Synapse 1.156.0 rejected it.
Do not assume that refreshing the key document makes every peer enforce the
cutoff, or that a seven-day refresh bounds acceptance on affected peers.

When retiring or replacing a facade, also revoke its pairing/link credentials
and remove its old public DNS/routing. Provision replacement link credentials
through normal enrollment; do not reuse a compromised node's secrets. These
steps prevent its continued use through your deployment, but cannot force a
remote server to forget a cached key or reject forged, backdated events.

## Facade storage pressure

On the admin socket, `POST /v1/facade/status` reports capacity per filesystem.
Managed checkpoints use a separate claim on the available device space and
configured budget. `checkpoint.refused` means the claim could not cover the
attempt, not that a write hit kernel ENOSPC. The file gate defers the retry
without undoing the transaction that triggered maintenance. Unpublished WAL
allocations are reclaimed. Ext4 may retain extent-tree metadata for the
original file mappings after the attempt's data blocks are released; those
blocks stay charged to the measured file allocation. After WAL publication a backfill or sync failure
can leave authoritative WAL. Status reports physical pressure as
`filesystemFull` and counts measured `checkpoint.retainedWalBytes` as protected.
Cache eviction can make room for the retry. `checkpoint.unavailable` means the
backend could not qualify for bounded maintenance; it never falls back to an
unbounded checkpoint. The live reservation backend is currently Linux ext4.
On cold startup, a validated, initialized managed database can open for reads
without a growth reservation, including when it needs to read committed data
from WAL. Backfill can wait for space. The facade can reclaim indexed cache
only after it opens the database and verifies its identity and cache index
(`capacity.coldStartReclamation`). Fresh databases, migrations, and other
startup writes still need space. If a required startup write cannot reserve
space, startup fails with retryable storage pressure before the admin socket
is available. Free space on the affected filesystem or increase the configured
budget as appropriate, then retry. Do not delete database or recovery sidecar
files.

On Linux, managed SQL temporary files live in private directories under the
Store's `.scratch`. On qualified ext4, allocation competes for both budget and
physical space with ordinary reservations. A refused allocation reports
retryable storage pressure; queries that do not need new space can still run.
`capacity.scratch.currentBytes` reports scratch file and directory blocks still
allocated. `peakBytes` reports the largest simultaneous allocation, including
spills reclaimed before the query returns.
`observedPeakBytes` is an alias for `peakBytes`. With unqualified filesystem
geometry, Linux still isolates and observes scratch but lets the filesystem
enforce available space; other platforms retain native temp defaults.
`capacity.scratch.accountingUncertain` indicates best-effort or incomplete
accounting, not an exact peak.

## Recovering facade conflict values

F2 keeps losing complete account-data, push-rules and profile revisions. A
runtime operator can inspect one semantic key on the private admin Unix socket;
this is not a Matrix endpoint and does not require the home link to be online.
Inspection returns operation identities, hashes, concurrent/superseded state
and the number of pending operations, never the values. Generic status does not
include them. Pending values with missing predecessor history are not exported
as complete alternatives.

```sh
curl --unix-socket /srv/communico/admin.sock -H 'Content-Type: application/json' \
  -d '{"kind":"account-data","localpart":"alice","roomId":"","type":"m.secret_storage.key.example"}' \
  http://localhost/v1/facade/conflicts
```

Use `kind:"profile"` or `kind:"push-rules"` with `localpart` for the other
complete registers. Select an `operationId` from `alternatives`, then POST the
same selector plus `operationId` and an absolute `exportfile` path to
`/v1/facade/conflicts/export`. The server creates a runtime-owned mode-0600 file
containing `{selector,operation}`; `operation.payload` is the stored opaque
JSON string after parsing and reserialization, not the original wire bytes.
Key order can change and large integer literals can be rounded during parsing.
Existing files and symlinks are never overwritten. The response
contains only the selected identity and path. Treat the file as private account
data, even when its contents are encrypted; do not put its contents in logs.

Export does not change the winner, stream cuts or operation history. Give the
selected value to the account owner through a private channel. They recover it
using ordinary authenticated account-data PUTs, profile field writes, or the
push-rules APIs, preserving any desired complete rule order. Those writes
validate normally and create new causal operations observing the held history;
the operator does not replace rows or reimport an old operation as a new write.
`m.tag` inspection is retained put/remove/reset history, labeled `retained`, not
a losing complete tag map; reconstruct the desired tags and use an ordinary
`m.tag` PUT. A deactivated account cannot use recovery to regain write authority.
