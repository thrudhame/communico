# Backup and restore

## Automated encrypted backups

Open **Admin > Backups** to create and confirm a server recovery kit. The
browser generates the private identity locally and uploads only its public
recipient. Save `communico-recovery-kit.txt` offline, private, and separate
from the server and every backup repository. This is the server recovery key;
it does not replace each user's own encrypted chat history recovery key.
Replacing a kit starts a new recovery epoch. A storage check on a new-epoch
point does not make old-epoch points decryptable with the new kit. Keep each
previous recovery kit as long as you want to inspect or restore retained or
pinned points from that epoch.

Reopen the downloaded file when prompted to confirm that you have the key.
From **Overview**, follow the checklist to **Backups** and add a destination.
Choose **Enable automatic backups** to test the destination and schedule the
first backup. The recommended schedule runs every 15 minutes and keeps 10
recent, 7 daily, 4 weekly and 6 monthly recovery points. Customize the schedule
and retention if needed. Wait for a checked recovery point on Overview.
Testing a destination proves access, not that a backup exists. A storage
check and a practice restore are separate checks.

Add local paths, mounted SMB or NFS shares, S3-compatible storage, SFTP, or
WebDAV destinations. SMB and NFS shares must already be mounted. Each
destination has its own schedule, including presets as frequent as every 15
minutes, and its own recent/hourly/daily/weekly/monthly retention and optional
storage budget. Native Turso LML2 log archiving captures incremental changes
without staging a full store copy, reuses unchanged objects, and falls back to
a snapshot when required.

Destination cards show the last protected cut, next run, health, and space
usage. Run a backup manually, pause or resume a schedule, test read-only and
writer access, verify stored objects, or practice a restore with the saved kit.
Configure Admin, Matrix, webhook, or ntfy notifications and an external
heartbeat. Protection is considered stale after 24 hours by default.

Managed HTTPS certificates and ACME keys are excluded by default. The
**Include managed HTTPS certificates and ACME keys** option applies to new
recovery points and avoids certificate re-issuance on restore. Enable it only
after considering that anyone holding both the recovery kit and repository can
decrypt the server's serving TLS private keys.

### Backblaze B2

Use HTTPS or loopback HTTP. Choose **Backblaze B2**, enter an application
key ID and application key, then choose **Find buckets**. Use a key scoped
to your backup bucket where possible. The backup writer needs to list,
read, write and delete files. An unrestricted key also needs permission to
list buckets. Select the bucket and use a dedicated folder that matches any
key prefix restriction. Record the bucket and folder for recovery.

Communico uses the discovered regional S3 endpoint and B2 file versions.
It checks for existing versions and delete markers before uploading.
After reading back the bytes by version ID and checking any JSON record
by name, it checks that the uploaded version is still the only one.
Before enabling automatic backups it also tries a duplicate
write, checks that the original bytes are still visible and deletes the
probe by version ID.

Use a dedicated folder for each writer. These checks detect conflicts but
cannot make creation atomic. Concurrent uploads to the same name can be
briefly visible and both attempts can fail. Communico only removes its own
version on conflict. An interrupted upload or failed cleanup can leave a
version behind.

Normal retention deletes hide files with delete markers. Older versions can
still incur storage charges. Review B2 lifecycle rules for the folder and
avoid rules that hide or expire files still needed for recovery.

## Guided recovery

Setup and the recovery CLI verify signed commits and retention records before
selecting a point. By default they use the newest retained point. A retired
point is unavailable even if a hold still protects its files. If the selected
point fails verification, recovery stops rather than choosing an older backup.

### Initial Setup

On the Setup Welcome screen, choose **Restore from backup** to recover an
existing Home server before creating a new identity. Use HTTPS or loopback
HTTP, such as an SSH loopback forward; plain LAN HTTP is refused. Enter the
console recovery bootstrap code printed as `setup: recovery bootstrap code:`,
choose the backup destination, and load `communico-recovery-kit.txt` directly.
Compatible `.json` kits also work. For B2, use the same bucket and folder;
recovery only needs list and read access to the files. Inspection is read-only.
Select a recovery point and review its time: later changes may be lost.
The inventory counts account databases, not individual Matrix users. If
you change the recovery point or repository, review the new inspection and
the replacement settings before confirming that the old server is stopped.

Initial Setup restores Home backups only and inspects using only the loaded
recovery kit's writer key. If a repository spans multiple recovery epochs after
a key rotation, use `communico backup-recover` with `--retired-keys` instead.
Initial Setup does not create a new administrator or password. You can grant
Admin access to existing active local Matrix accounts from the restored server.
Leaving the list blank disables Admin sign-in. Restored sessions are cleared;
sign in again with an existing account. If the point contains managed HTTPS
private keys, you must explicitly agree to restore them before proceeding.
Before applying the restore, stop and fence the old server, its backup jobs,
and its public routes so two writers never share one Matrix identity.

### Recovery CLI

Use `communico backup-recover` offline. Choose exactly one of
`--destination <root>` for a local repository or
`--destination-config <json>` for a JSON file containing a
`DestinationTarget` or a `DestinationRecord`. The target can be local, SMB,
NFS, S3, WebDAV, or SFTP.

```sh
# Read-only inspection; --point is optional.
communico backup-recover inspect --destination /srv/backups/communico \
  --kit /srv/secrets/communico-recovery-kit.txt

# Isolated practice restore into an empty candidate directory.
communico backup-recover practice --destination /srv/backups/communico \
  --kit /srv/secrets/communico-recovery-kit.txt \
  --candidate /srv/recovery/practice

# Replacement restore into a separate recovery target; both confirmations are
# required. Add --state-dir if an existing automated-backups state directory is
# being kept on this machine so its anchor is marked not_protected_after_restore.
communico backup-recover restore --destination /srv/backups/communico \
  --kit /srv/secrets/communico-recovery-kit.txt \
  --target /srv/recovery/restored --replace --fenced \
  --state-dir /srv/communico/automated-backups
```

For repositories spanning multiple recovery epochs after a key rotation, pass
`--retired-keys /srv/secrets/retired-writer-keys.json` containing a JSON array
of either retired public writer key strings or recovery epoch objects
(`[{ "writerKeyId": "...", "writerPublicKeyB64": "..." }]` from each retired
kit's checklist).

Do not point `--target` directly at a live `store.dir` such as
`/srv/communico/store`: restored LML2 and store-prefixed points place the
recovered databases under `<target>/store/` (and managed HTTPS files under
`<target>/store/managed-tls/` when opted in). After verifying the restored tree
and its JSON report under `<target>/recovery-reports/`, install
`<target>/store` as the server's configured `store.dir` while the old server is
stopped and fenced. After starting the restored server, open **Admin > Backups**
to create a fresh recovery kit and complete a checked backup to resume
protection.

All three actions accept `--retired-keys <json>` for retired public writer keys
or recovery epoch objects. Replacement also accepts `--state-dir <dir>` and
`--retention-dir <dir>`. Add `--restore-managed-https-keys` to `practice` or
`restore` only when intentionally recovering managed HTTPS private keys from a
point that contains them. The commands print JSON results.

## Legacy format-1 backup and restore

The sections below preserve the original format-1 `communico backup` and
`communico restore` procedures. Back up a running server, then
[restore it offline](#restore-a-server). If you lost a paired Facade, use the
[Facade replacement procedure](#replace-a-lost-f2-facade-with-its-recovery-log)
instead.

### Create a backup

Run these commands from the installation directory as the server user, with the
same layered configuration as the server:

```sh
./communico backup /srv/backups/communico-2026-11-14
# Equivalent: deno task backup -- /srv/backups/communico-2026-11-14
```

Backup works on a running home server or enrolled facade through its private
admin socket. A facade that is unenrolled or still serving in local restore mode
cannot be backed up until it enrolls. The CLI never opens live databases and
resolves relative destinations in the caller's working directory. The
destination's parent must exist; the destination must
not exist or overlap live data. The response is JSON with the published path,
backup ID, measured storage-admission pause in milliseconds and encryption mode.
Writes pause for the consistent whole-store cut, then resume while the bundle is
assembled. There is no configured backup duration deadline. Use the completed
bundle, not a copy of live database files or an unfinished private staging tree.

For measurements of the impact on live traffic, see
[Online backup performance](BACKUP-PERFORMANCE.md).

#### File descriptor limits

Size the service's file-descriptor limit for the complete backup inventory, not
`store.maxopenfiles`: a common cut must retain every room, tenant and the server
file simultaneously, including retired files not yet removed. On the qualified
Linux/Turso build, each newly opened source uses five descriptors (1/10/43 sources
used 5/50/215 additional descriptors). Budget at least `5 * (rooms + tenants + 1)`
for sources alone, plus export targets, HTTP connections, logs and runtime files;
already-open sources share their native owner. Inspect the running process's
`/proc/<pid>/limits` and peak `/proc/<pid>/fd` count under normal traffic and a
backup, and set the supervisor's `LimitNOFILE` or launch-shell `ulimit -n`
accordingly. `maxopenfiles` only sizes the ordinary idle cache, not this cut.

### What the backup includes

The format-1 bundle includes database files, signing private keys, password
hashes, uploaded local media, effective configuration, the original operator
overlay and referenced TLS/CA files. Payloads and manifest are mode 0600 in
private directories; the manifest is published last and records exact hashes
and sizes. Remote media cache, thumbnails, unfinished uploads, runtime sockets
and the backup passphrase source are excluded. Environment TURN credentials
remain external and must be supplied on the restored installation.

Configured facade link certificate/key/CA files and a present pairing bootstrap
are portable too. Deployment inputs are captured before the database cut, so a
bootstrap consumed by later durable enrollment is retained. An already-consumed
or missing pairing file is valid; durable enrollment no longer needs it.
Protected link keys, pairing inputs and passphrase inputs must retain the
existing server-user/private-mode ownership policy. Replacing a paired link's
TLS identity requires its normal re-enrollment flow.

The bundle excludes [managed TLS files](#managed-tls-files). Back them up
separately at the same recovery point.

### Encrypt a backup

`backup.encrypt` defaults to false. To use standard OpenPGP AES256 encryption,
install GnuPG (`gpg` and `gpgconf`) for the server and set:

```toml
[backup]
encrypt = true
passphrasefile = "/srv/secrets/communico-backup-passphrase"
```

The passphrase file must be owned by the server user and inaccessible to group
and others. Keep it separately from the archive; restore needs the same
passphrase through its own configuration. The manifest remains readable and
contains identifiers and operational metadata. Encryption does not securely
erase plaintext staging from the filesystem. Protect and copy the complete
bundle off-machine with your own scheduling/storage tools.

### Restore a server

Restore is explicit and offline. Stop and fence the original installation
before serving another copy of the same Matrix identity, including on another
machine. Configure the desired `store.dir` and `media.root` on the target, then:

```sh
COMMUNICO_CONFIG=/srv/communico/config/restore.toml \
  ./communico restore /srv/backups/communico-2026-11-14
# Equivalent: deno task restore -- <bundle> [--replace]
```

#### Managed TLS files

The ordinary bundle preserves managed TLS database metadata, not the serving
keys or certificate files in `store.dir/managed-tls`. If this state is in use,
keep a separate, encrypted backup of that directory for each role, from the
same recovery point as its database. For example, take a protected offline
snapshot of the complete store after stopping the role. Do not pair an online
database backup with a later copy of the directory: renewal can remove files
that an earlier database still references.

Restore each role's matching `managed-tls` directory under its own `store.dir`
after database restore and before starting the role. The runtime user must own
the directory (mode `0700`) and files (mode `0600`); do not use symlinks. A missing
or mismatched referenced file blocks managed TLS rather than generating a new
key. Recover the matching snapshot; home does not recover its key from the
facade. Do not copy a private key into the ordinary backup bundle.

#### Verify the restore and start the server

Target parents must be writable by the server user; missing parents are created
where permitted. Restore verifies the exact bundle, supported
native/schema versions and application references, then migrates private copies,
audits media and signing identity, sanitizes consuming keys and sync delivery
boundaries, and writes a durable operator report before promotion. The archive
is never modified. Nonempty targets refuse unless `--replace` is explicit;
replacement preserves prior store and media roots and prints their paths.
Neither replacement nor a stale socket bypasses a running owner's store lock.
An interrupted two-root promotion fences startup; rerun the offline command to
recover the original pair before retrying. Do not manually combine roots.

The JSON result names `configPath`, `reportPath` and retained replacement paths.
Read the report, supply any external secrets, and start with the generated config:

```sh
COMMUNICO_CONFIG=<configPath> ./communico start
```

The generated configuration retains the Matrix server name/signing identity,
uses the target storage/native/admin paths and portable bundled TLS/CA paths,
and respects explicit target config/environment overrides. Normal startup is
never an automatic restore and refuses a missing or modified required report.
After that durable report boundary, retained delayed, push and federation work
resumes with normal semantics; there is no additional approval flag.

#### Recovery limits

An older archive cannot recover post-cut messages, credentials/revocations,
cancellations, peer acknowledgments or client private keys. Old credentials and
jobs may revive; external side effects may repeat. Restored OTK/fallback pools
are cleared so clients can refill them. The server reports an explicit empty
unused-fallback list, but retained clients may wait for their normal rotation:
matrix-sdk-crypto 0.19.1 replaces an existing fallback only once it is 7 days old.
Fallback keys are used only when one-time keys run out; devices can refill OTKs
while their server fallback pool remains empty until client rotation. Archived
fallback keys are never republished because they may already have been used.
Do not reset client crypto stores or change clocks to force rotation.
Ordinary sync receives a fresh recovery
identity, sliding positions expire, and peers receive device-list resnapshot
resets. Keep clients' crypto stores. These mechanisms do not reconstruct lost
private keys. Ordinary recovery sends admitted restored state at an empty,
limited timeline boundary; archived history remains available by pagination.
Clients can still display rooms created after the cut and account-data types
first written after it: the archive cannot name those objects to remove them
from newer caches. Before optional signout, have clients securely preserve their
private crypto stores and recovery secrets; the server cannot export those stores.
An operator can then optionally use existing device/token
revocation to sign users out so clients drop these caches on next login. This
is never automatic.
The report records sanitation, pending work and these security/RPO implications.

For enrolled deployments, the private report also inventories facade control
revisions, received/applied and acknowledged journal cuts, retained record and
mailbox identities, frozen egress digests, membership results and causal
frontier/conflict identities. Tenant inventories include device-operation
histories, key-consumption tombstones, routed to-device targets (including ACKed
and cancelled targets), inbox/ACK cuts, link-application receipts and profile
fanout progress. Payloads, credentials, signing keys and dispatch/ACK secrets are
not copied into this inventory. It is an inspection of the captured local cut,
not proof that a surviving node has reconciled its newer suffix or permission to
reassign an owner. A facade journal cannot replace a coherent home backup or
recover data absent from every surviving copy.

## Replace a lost F2 facade with its recovery log

Use this procedure with a verified-backup-format bundle of the **enrolled
facade**, not a backup of home. Both roles need restore support. Use the same
Matrix server name and configured facade node slot on the replacement. Keep
the archive and any passphrase protected and available to both roles. The
ordinary `restore` command is not this procedure.

1. **Fence the lost facade first.** Stop it and disable its supervisor or
   isolate the machine so it cannot restart, reach home, or serve or send
   Matrix traffic. Remove its public route before assigning that route to the
   replacement. A grant revocation or a local store lock is not a network
   fence. Do not bring the old installation back with its old identity.
2. Configure the replacement with fresh empty store and media roots, the
   same public client address, and working TLS/link paths. Do not copy the old
   live store or use its pairing file. If public HTTPS was managed by the
   old installation, supply explicit manual TLS for local mode; managed TLS
   needs a new active grant. Run as the service user:

   ```sh
   COMMUNICO_CONFIG=/srv/communico/facade.toml \
     ./communico facade restore /backups/facade-cut --fenced
   ```

   `--fenced` is the operator's confirmation, not an automated test. The
   command verifies the bundle and writes a durable report and recovery log
   before starting the facade. The archive is read-only and is not promoted
   into the writable store. The JSON summary names `reportPath` and the archive
   digest. After a clean restore, use `./communico start` with the same target
   config on restart; do not repeat `facade restore` against those roots.
3. At the fresh facade, POST `{}` to `/v1/facade/initialize` on its private
   admin socket. When home is ready, run on home as its service user:

   ```sh
   ./communico home replace "$old_pairing" /backups/facade-cut "$node" \
     "$new_link_url" "$facade_link_cert_pin" "$expiry_ms" "$new_bundle" --fenced
   ```

   Use the replacement's reachable HTTPS link URL, the lowercase hex SHA-256
   of its link certificate's DER SubjectPublicKeyInfo, and an expiry in Unix
   milliseconds. Use an unused output path matching home's `facade.pairfile`.
   The command retires the old link grant, creates a fresh pairing, and binds
   the verified archive to it before writing the protected bundle. On failure
   it does not restore the old grant. A `cleanupWarning` with a `digest` is a
   committed binding with scratch cleanup still due, not a request to bind again.
4. Transfer the new mode-0600 bundle securely to the facade and POST its
   local path as `{"bundlefile":"/srv/communico/new-pairing.json"}` to
   `/v1/facade/accept` on the facade admin socket. For either admin request use
   `curl --unix-socket "$admin_socket" -H 'Content-Type: application/json'`
   with `--data` and the matching `http://localhost/v1/facade/...` URL. Keep
   the pairing secret out of logs and remove the files from both roles after
   enrollment. Completion seals local mode once; home retires the old Matrix
   signing key at confirmation. Loss of the link after sealing does not
   switch the facade back to the archive. Retired sessions from the lost facade
   receive `401 M_UNKNOWN_TOKEN` without `soft_logout: true` (Matrix hard
   logout). Clients sign in fresh on the replacement with a new device ID
   and restore encrypted history from key backup using their recovery key.

**Local mode.** An existing eligible archived session can sync, read permitted
history, and send supported non-membership events. Keep it signed in: a new
password login creates a device and returns 503 until home is available.
The archive may predate newer
memberships and credential changes. The local view cannot prove later actions
that were absent from the backup. Events are signed on the archived room heads
with their final IDs, only while the archived home-approved signing key is
valid. After expiry, reads still work but room sends are unavailable. Current
rooms in the local view determine the audience for outbound messages, typing,
presence and public receipts. A lane with uncertain archived sends waits for
home. New sends use a fresh transaction namespace; they cannot confirm what
the lost facade already sent. Peers can reject a branch under their newer state.
Inbound transactions, unproved peer reads, membership changes, archived
one-time keys, device/cross-signing changes, and push delivery do not run in
local mode. Clients may have to retry requests or reset sync when the fresh
replica takes over. Keep client crypto stores and recovery secrets.

By default (`facade.allowlocalrestorekeysquery = true`), client `POST
/_matrix/client/v3/keys/query` serves archived public device and cross-signing
keys during local restore, so clients with the necessary encryption sessions
can keep sending encrypted messages. Remote users are served from the archived
cache; cache misses are reported without contacting other servers. Set
`facade.allowlocalrestorekeysquery = false` (or
`COMMUNICO_FACADE_ALLOWLOCALRESTOREKEYSQUERY=false`) to return `503
M_UNAVAILABLE` on client key queries and pause encrypted sends that need a
query until replacement enrollment. Key claims, uploads and federation key
queries remain unavailable in local restore.

**Replay and limits.** Home compares the retained archive's own work and the
sealed local log with its current state. It keeps exact results it already
knows and applies eligible missing work through the normal owners, without
assigning new room event IDs. It does not treat derived or home-owned replicas
as original writes. A definitive federation result is not sent again; uncertain
local custody retries the exact transaction and bytes before that destination
continues. An archived EDU that no longer fits the configured link limit is
terminal, not silently truncated. The restore report inventories the verified
cut and pending work. Replay records known/applied outcomes or waiting/refused
results: unknown work without a provable receipt, unprovable archive evidence,
authority or destination refusals, and `room-dropped` for rooms home has
retired. These results do not imply that an operation absent from both copies
can be recovered. Do not purge either copy to try to force replay.

Known follow-ups from the #204 restore review: performance of archive scans,
proof and replay; pre-existing issues outside restore; accuracy of some reports
or self-healing on a subsequent pass; and test coverage/fixture cleanup. They
are not operator recovery steps.
