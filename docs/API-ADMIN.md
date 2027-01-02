# Admin HTTP API v1

## Listener

The Admin HTTP API shares the Home Admin UI listener, separate from Matrix
on `8008`. Use the [Admin UI address](ADMINISTRATION.md#admin-ui) as the API
base. This loopback example uses `8009` in `config/communico.toml` (or the
overlay selected by `COMMUNICO_CONFIG`):

```toml
[admin]
users = ["@alice:matrix.example"]

[admin.http]
bind = "127.0.0.1"
port = 8009
origins = []
sessionseconds = 604800
```

The default `bind = ""` disables this listener. Its routes are absent on the
Matrix client, federation and LAN HTTPS listeners and on facade nodes. The
private Unix admin socket remains available independently. Host-path
operations such as backup, federation certificate writes, facade enrollment
and conflict export remain on the Unix socket. TLS resume is a facade-only
Unix socket operation; the home Admin HTTP API exposes TLS status and rotation.

## Authentication and Origin

Option B uses an existing local Matrix account whose full MXID is in
`[admin] users`. Sign-in verifies its Matrix password. Admin sessions have
separate opaque tokens stored as hashes in the server database. Matrix client
access tokens cannot authenticate Admin HTTP. An expired session, removal from
`admin.users`, and account deactivation all invalidate admin access. Restoring
a backup does not reinstate admin sessions. `sessionseconds` controls new
sessions (default seven days, minimum 60 seconds).

| # | Client  | How to sign in and authenticate                                                                                                                                                                                                                                                               |
| - | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | Browser | `POST /api/v1/session` with `username`, `password`, optional `deviceName`, and `use: "cookie"` (the default). Send an allowed `Origin`. Subsequent requests use `communico_admin_session` (`HttpOnly; SameSite=Strict; Path=/`, with `Max-Age` and `Secure` when the request URL uses HTTPS). |
| 2 | CLI     | `POST /api/v1/session` with the same fields and `use: "bearer"`. Supply an allowed `Origin` or an explicit placeholder `Authorization: Bearer bootstrap` for this public sign-in only. The response includes `token`. On authenticated routes send `Authorization: Bearer <token>`.           |

`username` can be a localpart or a full local MXID. Any `Authorization` header
takes precedence over the cookie, including an invalid header.

The first Home setup issues `communico_admin` with the same cookie attributes.
It authenticates the admin session when the wizard hands over to Admin HTTP,
including when both use the same port.

For every method other than `GET`, `HEAD` and `OPTIONS`, the request `Origin`
must exactly match the request URL's origin or an entry in `admin.http.origins`.
An HTTP request with an explicit Bearer header may omit `Origin`; a supplied
Origin must still match. Every WebSocket upgrade requires a matching `Origin`,
including upgrades with Bearer credentials. `null` and `*` are never accepted.
Use canonical HTTP(S) origins without credentials, paths, queries, fragments
or trailing slashes. The allowlist is for Origin validation; the listener does
not itself serve cross-origin CORS responses for authenticated routes.

## Discovery, sessions and WebSocket events

Paths in the tables below are relative to `/api/v1` unless shown in full. All
live Admin HTTP routes require an admin session except `GET /discovery`,
`GET /session`, `POST /session` and `GET /setup/status`. The Initial Setup
recovery routes below use a separate temporary listener and their own recovery
authentication.

| # | Method and path        | Request                                              | Success                                                                                                                      |
| - | ---------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1 | `GET /discovery`       | Optional `Origin` for discovery                      | `200 { product, version, apiVersion, features, serverName, role, originAllowed, signIn }`                                    |
| 2 | `GET /session`         | Optional session                                     | `200 { authenticated: false, signIn, serverName, version }` or `{ authenticated: true, user, session, serverName, version }` |
| 3 | `POST /session`        | `{ username, password, deviceName?, use? }`          | `201 { user, session }` and `Set-Cookie` for cookie use, or `201 { user, session, token }` for Bearer use                    |
| 4 | `DELETE /session`      | Empty                                                | `204`, clears the cookie and closes the session's event sockets                                                              |
| 5 | `GET /sessions`        | None                                                 | `200 { sessions }`, listing the caller's unexpired sessions                                                                  |
| 6 | `DELETE /sessions/:id` | Empty                                                | `204`, revokes the caller's selected session and closes its event sockets                                                    |
| 7 | `GET /events`          | WebSocket upgrade, credentials and matching `Origin` | `101`                                                                                                                        |
| 8 | `GET /setup/status`    | None                                                 | `200 { setupRequired: false }` on the live Home Admin HTTP listener                                                          |

Discovery returns `product: "communico"`, `apiVersion: 1`, `role: "home"`, and
the available feature names: `sessions`, `events`, `status`, `rooms`, `reports`,
`federation`, `facade`, `config`, `warnings`, `users`, `storage`, `backups`
when automated backups are available, and `logs`.
`signIn` is `"login"` or `"disabled"`; `originAllowed` is false when the
supplied Origin is absent or does not match. The session `user` has `userId`,
`localpart`, `displayName` and `avatarUrl`. A `session` has `id`, `deviceName`,
`userAgent`, `createdAtMs`, `lastUsedAtMs` and `expiresAtMs`.

The first WebSocket message is
`{"type":"hello","bootId":"<uuid>","heartbeatMs":25000}`. Changes are sent
as `{"type":"changed","topics":["users","config"]}` (example topics),
coalesced over 150 ms. Topics are `federation`, `rooms`, `reports`, `facade`,
`config`, `users`, `storage`, `warnings` and `backups`. Frames are invalidation
hints; fetch the corresponding REST data after a change or reconnect. The server
sends `{"type":"ping"}` on heartbeats; the client need not reply
with an application message. A revoked, deactivated, expired or demoted
session closes with `4401`; server shutdown closes with `1001`. A new `bootId`
means the in-memory log sequence has restarted.

## Server status, rooms and reports

| # | Method and path             | Request                                                                                                                            | Success                                                                               |
| - | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 1 | `GET /status`               | None                                                                                                                               | `200 { status: { server, version, uptimeSeconds, role, adminHttp: { bind, port } } }` |
| 2 | `GET /rooms`                | Optional `purgeable=true` (default false, lists all)                                                                               | `200 { rooms }`                                                                       |
| 3 | `POST /rooms/:roomId/drop`  | Empty                                                                                                                              | `200 { result }`                                                                      |
| 4 | `POST /rooms/purge`         | `{ olderThanMs? }`, a timestamp in milliseconds or `null` for no age filter                                                        | `200 { result }`                                                                      |
| 5 | `GET /reports`              | Optional `status` (`open` or `resolved`), `kind` (`event`, `room` or `user`), `after` (report ID), `limit` (default 100, max 1000) | `200 { reports, nextAfter }`; `nextAfter` is `null` at the end                        |
| 6 | `POST /reports/:id/resolve` | `{ resolution }` (string)                                                                                                          | `200 { report }`                                                                      |

## Automated backups

These routes are available when the Home server has the automated backup
runtime. They require the normal admin session and Origin checks. Backup
mutations publish the `backups` WebSocket topic; a cancelled active run also
publishes it.

| #  | Method and path                                               | Request                                                               | Success                                                                                                                     |
| -- | ------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1  | `GET /api/v1/backups/status`                                  | None                                                                  | `200 { format, includeManagedHttpsKeys, anchor, destinations, catalog, notifications, jobs, recentNotificationDeliveries }` |
| 2  | `PUT /api/v1/backups/options`                                 | `{ includeManagedHttpsKeys }` (boolean)                               | `200 { includeManagedHttpsKeys }`                                                                                           |
| 3  | `POST /api/v1/backups/kit/challenge`                          | `{ recipient }`, a valid public `age1...` recipient                   | `200 { challengeId, encryptedChallenge, checklist }`                                                                        |
| 4  | `POST /api/v1/backups/kit/rotate`                             | Same as challenge                                                     | `200 { challengeId, encryptedChallenge, checklist }`                                                                        |
| 5  | `POST /api/v1/backups/kit/confirm`                            | `{ challengeId, response }`                                           | `200 { result: null }`                                                                                                      |
| 6  | `GET /api/v1/backups/kit/checklist`                           | None                                                                  | `200 { checklist }`; `checklist` is `null` without an anchor                                                                |
| 7  | `POST /api/v1/backups/destinations`                           | `{ id?, name, target, schedule, retention, enabled? }`                | `201 { destination }`                                                                                                       |
| 8  | `PATCH /api/v1/backups/destinations/:id`                      | At least one of `name`, `enabled`, `target`, `schedule`, `retention`  | `200 { destination }`                                                                                                       |
| 9  | `DELETE /api/v1/backups/destinations/:id`                     | Empty                                                                 | `204`; removes the connection, not repository data                                                                          |
| 10 | `POST /api/v1/backups/destinations/:id/test-readonly`         | Empty                                                                 | `200 { report }`                                                                                                            |
| 11 | `POST /api/v1/backups/destinations/:id/test-writer`           | Empty                                                                 | `200 { report }`                                                                                                            |
| 12 | `POST /api/v1/backups/destinations/:id/run`                   | `{ kind?, label?, maintenanceLinkId? }`                               | `200 { job }`                                                                                                               |
| 13 | `POST /api/v1/backups/destinations/:id/pause`                 | Empty                                                                 | `200 { result: null }`                                                                                                      |
| 14 | `POST /api/v1/backups/destinations/:id/resume`                | Empty                                                                 | `200 { result: null }`                                                                                                      |
| 15 | `POST /api/v1/backups/destinations/:id/cancel`                | Empty                                                                 | `200 { cancelled }`                                                                                                         |
| 16 | `POST /api/v1/backups/destinations/:id/scrub`                 | `{ pointId? }`                                                        | `200 { scrub }`                                                                                                             |
| 17 | `POST /api/v1/backups/destinations/:id/drill`                 | `{ pointId, kit }`; `kit` is the saved recovery kit text              | `200 { drill }`                                                                                                             |
| 18 | `POST /api/v1/backups/destinations/:id/erase`                 | `{ confirmId }`, exactly matching `:id`                               | `200 { result: null }`                                                                                                      |
| 19 | `GET /api/v1/backups/destinations/:id/points`                 | None                                                                  | `200 { points, retentionPreview }`                                                                                          |
| 20 | `POST /api/v1/backups/destinations/:id/compare`               | `{ olderId, newerId }`                                                | `200 { comparison }`                                                                                                        |
| 21 | `POST /api/v1/backups/destinations/:id/points/:pointId/pin`   | Empty                                                                 | `200 { result: null }`                                                                                                      |
| 22 | `POST /api/v1/backups/destinations/:id/points/:pointId/unpin` | Empty                                                                 | `200 { result: null }`                                                                                                      |
| 23 | `PUT /api/v1/backups/notifications`                           | `{ channels?, heartbeat?, staleAfterMs? }`; `heartbeat` may be `null` | `200 { result: null }`                                                                                                      |
| 24 | `POST /api/v1/backups/notifications/test`                     | `{ destinationId }`                                                   | `200 { deliveries }`                                                                                                        |

Kit challenge/rotation, B2 discovery and practice restore drills additionally
require HTTPS or loopback HTTP. Other backup requests reject private recovery
identities.

`POST /api/v1/backups/b2/buckets` accepts `{ applicationKeyId, applicationKey }`
and returns `200 { endpoint, region, buckets, namePrefix }`. `buckets` contains
authorized bucket names. Discovery checks the key's file permissions for
backup, without writing to the bucket. Use the selected bucket and endpoint
in an S3 target. Discovery does not save credentials or return a B2 token.

Destination creation and updates also accept `verifyWriter: true` alongside
the fields above. This requires an active kit and probes the proposed writer
before saving. For S3, a duplicate write must be rejected and the original
bytes must remain intact. A failed probe returns
`400 writer_verification_failed` without saving the change.

For `https://s3.<region>.backblazeb2.com` with a matching region and root
path, the writer uses B2 version checks (`b2_versioned_write`) instead of
provider conditional PUT (`conditional_write`). It lists versions before
and after each upload and verifies the bytes by version ID. Existing versions
and delete markers block reuse. Conflict detection is not atomic; use one
writer per folder. Probe cleanup deletes the specific uploaded version.
Other S3 endpoints require `If-None-Match: *`. HTTP 501 does not trigger
a retry without that condition.

`includeManagedHttpsKeys` defaults to false and is read when each backup run
starts, so changes apply only to runs that start after the change (not runs
already in progress).
For a run, `kind` is `manual` or `maintenance` and defaults to `manual`.
Notification channels have kind `admin`, `matrix`, `webhook`, or `ntfy`.
`staleAfterMs` defaults to `86400000` (24 hours). Matrix channels require a
configured Matrix notification sink.

A local, SMB, or NFS `target` is
`{ kind, root, expectedDev?, mountLabel?, sameMachineWarning? }`; `expectedDev`
may be `null`, and `sameMachineWarning` defaults to false. S3, SFTP, and
WebDAV targets use `{ kind, config }`. S3 configuration uses `endpoint`,
`bucket`, `region`, `accessKeyId`, `secretAccessKey`, and optional `id`,
`prefix`, `sessionToken`, `pathStyle`. SFTP uses `host`, `username`,
`hostKeySha256`, `rootPath`, and optional `id`, `port`, `password`,
`privateKey`, `passphrase`, `connectTimeoutMs`, `operationTimeoutMs`. WebDAV
uses `baseUrl` and optional `id`, `username`, `password`, `bearerToken`.
Responses omit secret fields (such as S3 `secretAccessKey` / `sessionToken`,
SFTP `password` / `privateKey` / `passphrase`, WebDAV `password` /
`bearerToken`, and notification bearer tokens), while retaining non-secret
identifiers such as S3 `accessKeyId` and SFTP/WebDAV `username`, as well as
notification webhook, ntfy, and heartbeat URLs without redaction (avoid placing
secrets directly in notification URL paths or query strings).

`schedule` is `{ rule, timeZone, enabled }`. Its rule is
`{ kind: "interval", intervalMinutes }`,
`{ kind: "daily", hour, minute }`, or
`{ kind: "weekly", weekday, hour, minute }`. `retention` is
`{ recent, hourly, daily, weekly, monthly, timeZone, budgetBytes? }`, with
`budgetBytes` set to a non-negative integer or `null`.

## Initial Setup recovery

`POST /api/v1/setup/restore/b2/buckets`, `POST /api/v1/setup/restore/inspect` and
`POST /api/v1/setup/restore/apply` exist only on the temporary Initial Setup
listener. They do not use an admin session. Every request must have an `Origin`
exactly matching the setup URL, use HTTPS or loopback HTTP, and supply the
console bootstrap code in `X-Communico-Recovery-Code`. Plain LAN HTTP returns
`403 trusted_transport_required`; a missing or invalid code returns
`401 recovery_code_invalid`. Setup accepts one operation at a time and returns
`409 setup_busy` when an operation is already running or setup has finished.
Restore bodies are limited to 64 KiB. The B2 route has the same request and
response as Admin discovery but requires only read and list access.

| # | Method and path                      | Request                                                                                                                                                                                                                                        | Success                                                                              |
| - | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1 | `POST /api/v1/setup/restore/inspect` | `{ target, kit, pointId? }`; `kit` is the recovery kit JSON object                                                                                                                                                                             | `200 { preview, availablePoints, storeDir }`                                         |
| 2 | `POST /api/v1/setup/restore/apply`   | Inspection fields plus `replace: true`, `oldServerFenced: true`, `serverName`, `publicUrl`, `adminBind`, `adminPort`, `mediaCacheBytes`, `federationEnabled`, `allowUnencryptedCreation`, and optional `restoreManagedHttpsKeys`, `adminUsers` | `200 { role, serverName, adminPort, pointId, restoredManagedHttpsKeys, reportPath }` |

Inspection returns only retained IDs in `availablePoints` and verifies the
selected point without changing the destination or installation. Omitting
`pointId` selects the newest retained point. A retired or unknown `pointId`
returns `400 invalid_restore_request`.

Apply accepts only a Home backup, requires explicit replacement
and old-server fencing confirmations, and starts the restored Home. Optional
`adminUsers` contains existing active local Matrix user IDs and defaults to
`[]`. `restoreManagedHttpsKeys` defaults to false. If the point includes managed
HTTPS private keys, apply refuses without explicit opt-in using
`400 managed_https_opt_in_required`.

## Federation

| #  | Method and path                              | Request                                                                              | Success                           |
| -- | -------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------- |
| 1  | `GET /federation/blocks`                     | None                                                                                 | `200 { blocks }`                  |
| 2  | `POST /federation/blocks`                    | `{ pattern, note? }`                                                                 | `201 { block }`                   |
| 3  | `DELETE /federation/blocks/:pattern`         | Empty                                                                                | `200 { result }`                  |
| 4  | `GET /federation/peers`                      | None                                                                                 | `200 { peers }`                   |
| 5  | `POST /federation/peers`                     | `{ name, trust, host?, port?, pin?, note? }`; `trust` is `ca`, `pinned` or `keyname` | `201 { peer }`                    |
| 6  | `DELETE /federation/peers/:name`             | Empty                                                                                | `200 { result }`                  |
| 7  | `GET /federation/pending`                    | None                                                                                 | `200 { pending }`                 |
| 8  | `POST /federation/pending/:name/approve`     | `{ host?, port? }`                                                                   | `200 { result }`                  |
| 9  | `POST /federation/pending/:name/reject`      | `{ block? }` (boolean, default false)                                                | `200 { result }`                  |
| 10 | `GET /federation/keys`                       | Optional `name` (to include changes for that server)                                 | `200 { servers, changes }`        |
| 11 | `POST /federation/keys/:name/forget`         | Empty                                                                                | `200 { result }`                  |
| 12 | `POST /federation/keys/:name/accept`         | Empty                                                                                | `200 { result }`                  |
| 13 | `GET /federation/outbox`                     | Optional `destination`                                                               | `200 { outbox }`                  |
| 14 | `POST /federation/outbox/:destination/retry` | Empty                                                                                | `200 { result: null }`            |
| 15 | `POST /federation/outbox/:destination/prune` | Empty                                                                                | `200 { result }` (number removed) |

## Facade and TLS

| # | Method and path           | Request                                                                                                    | Success                                                                            |
| - | ------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 1 | `GET /facade/status`      | None                                                                                                       | `200 { facade }`                                                                   |
| 2 | `GET /facade/replication` | Optional `scopes` (comma-separated)                                                                        | `200 { replication }`                                                              |
| 3 | `GET /facade/conflicts`   | `kind` (`account-data`, `profile` or `push-rules`) and `localpart`; `roomId` and `type` for `account-data` | `200 { conflicts }`                                                                |
| 4 | `POST /facade/revoke`     | `{ pairing }` (ID)                                                                                         | `200 { result: { id, revision } }`                                                 |
| 5 | `GET /facade/tls/status`  | None                                                                                                       | `200 { tls }`                                                                      |
| 6 | `POST /facade/tls/rotate` | Empty                                                                                                      | `200 { result: { generation, spkiSha256 } }` if managed TLS rotation is configured |
| 7 | `POST /facade/pair`       | `{ facadeCode }`, the `communico-facade-v1:` code from the facade setup wizard                             | `201 { ok: true, id, node, homeCode, restartRequired }`                            |

Pairing requires the normal admin session and Origin checks. Home verifies the
facade link certificate against its pin and URL, saves it in `facade.linkcacerts`,
creates Home link credentials if needed, and adds the node to `facade.nodes`.
The response `homeCode` is a `communico-home-v1:` code containing the enrollment
bundle and Home's public link certificate. Paste it into the facade wizard.
The code contains a short-lived enrollment secret. Home keeps a protected copy
per pairing for its restart. `restartRequired` reports pending facade settings;
generating a code does not restart Home. Home supports up to five active
Facade slots. Managed Facades must agree on the ACME environment.

### Home fleet readings

`GET /facade/status` returns the same array under `facade` as the Home Unix
socket returns under `result` for `/v1/facade/status`. An empty registry is
`[]`. Times are Unix milliseconds on Home. Each row has `id` (pairing ID),
`node`, `state`, `revision`, `asOf` (snapshot time) and, when available,
`roamingDuplicateTransactions`. Use the pairing ID for actions and selection:
a replacement can reuse the node name. `pending` and `granting` rows include
`restartRequired` for pending Home Facade settings. A `revoked` row may have
`retiredAt`. These rows have no current link, journal or peer readings.

Only `paired` rows count toward the fleet. A current binding adds:

| # | Field               | Meaning                                                                                                                                                                                                                                                                                                                     |
| - | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | `incarnation`       | Facade store identity from the enrollment transcript.                                                                                                                                                                                                                                                                       |
| 2 | `link`              | `{ state, lastContact, stale }`. `lastContact` is the last successful validated worker hello, or `null` since worker start. `connected` requires a ready worker and fresh contact. `lost` means readiness failed after contact. `unknown` means no contact yet or an expired observation without a failure signal.          |
| 3 | `freshForMs`        | One live poll interval plus the finite link request deadline (`federation.timeoutms`). Date observations against `asOf`. A stale reading is historical even when its value was positive.                                                                                                                                    |
| 4 | `pending`           | `{ outbound, inbound }` records at Home's registry and journal cut. Outbound sums published minus acknowledged applied per stream. Missing acknowledgements start at zero. Inbound sums received minus locally applied. Each direction is `null` if no streams are known or cuts disagree. Zero covers known journals only. |
| 5 | `version`           | Running Facade version at `link.lastContact`, or `null`.                                                                                                                                                                                                                                                                    |
| 6 | `disk`              | `{ availableBytes, totalBytes, observed }` or `null`. Space available to the service on the store filesystem, not a storage budget. Home subtracts the sample age from contact time so a cached reading keeps its age.                                                                                                      |
| 7 | `peers`, `observed` | Optional directional reports from this row's Facade and their Home observation time. Each entry is `{ node, connected, rosterRevision }`. Only targets matching the current signed roster revision and membership are included. An absent entry says nothing about connectivity in either direction.                        |

The link is independent of managed TLS and journal backlog. A lost Home
link does not establish a public outage. Disk and version are independent
optional fields on the authenticated Home hello response. Older Facades can
omit them; older Home readers can ignore them. Status reads never probe a
Facade. Refresh on `facade` and `config` events and use the Admin heartbeat
for dated readings and progress. A failed Admin read is not a link failure.

### Managed TLS

`GET /facade/tls/status` retains the single-node fields. In multi-node
mode, `nodes` contains each configured node's observation, with optional
`pairing: { id, state }`, `linkReady`, `lastExchange`, `error` and
`inventory: { active, pending, rotation, leaf, delivery }`. Match both
`node` and `pairing.id` to a current paired row. A delivery acknowledgement
does not confirm a public HTTPS listener. `lan` and `listener` describe
Home's separate LAN listener.

The top-level binding is the selected ACME grant, or an active pairing for
key staging before an issuer is ready. Multi-node `schedule` is `null` when
unavailable, otherwise `{ state, nextRenewal, nextAttempt, caRetryAt,
lastSuccess, lastError, uncertainOrderRetries }` for Home's shared issuance.
Rotation acts on the shared key, not an individual node. The TLS `link`
fields are not the fleet connectivity source.

## Settings and warnings

| # | Method and path              | Request                                                                                                           | Success                                                          |
| - | ---------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1 | `GET /config`                | None                                                                                                              | `200` settings view                                              |
| 2 | `PATCH /config`              | `{ expectedRevision, changes }`; `changes` maps dotted leaf names to values or `null` to remove the overlay entry | `200` updated settings view                                      |
| 3 | `POST /config/reload`        | Empty                                                                                                             | `200` reloaded settings view                                     |
| 4 | `GET /warnings`              | None                                                                                                              | `200 { warnings }` (active warnings not dismissed by the caller) |
| 5 | `POST /warnings/:id/dismiss` | Empty                                                                                                             | `204`, dismisses the current warning occurrence for the caller   |

The settings view is
`{ settings, revision, pendingRestart, restartRequired, lastReloadError }`.
A setting includes `key`, `type`, `apply`, `section`, `description`, `secret`,
`env`, `source`, `savedSource`, `value` and `savedValue`; it can include `unit`,
`min`, `max` and `allowed`. The `value` is active; `savedValue` is the effective
value of the saved configuration. Secret settings return `null` for both
values, with an `isSet` flag. `apply` is `live`, `restart` or `unused`.
`pendingRestart` lists the restart-bound leaves whose saved values differ from
the active values. `lastReloadError` is `null` or `{ ok: false, atMs, problems }`.

`communico.toml` is the single source of truth for the editable settings.
Precedence is shipped `defaults/communico.toml`, then the operator overlay
(normally `config/communico.toml`), then `COMMUNICO_*` environment overrides.
The API validates and atomically updates the operator overlay, then calls the
same reload owner used by manual file edits, `SIGHUP` and the explicit Unix
socket and HTTP reload routes. Shipped defaults and environment overrides
cannot be edited through the API. `revision` is an opaque revision of the
saved overlay; send the revision read by the editor to avoid overwriting
other changes. On `config_conflict`, fetch a fresh view before retrying.

The file watcher handles atomic replacements of the overlay. A valid reload
publishes all live changes together. Restart-bound values stay active until
restart, and invalid files leave the last valid configuration running.
The settings API refuses changes that would remove the acting admin from
`admin.users`; an operator editing the file directly can still change it.

`media_cache_unlimited` is active when the global byte cap is zero and either
the remote or thumbnail byte cap is zero. Its response fields are `id`,
`fingerprint`, `message` and `settings`. A dismissal belongs to that admin and
the current warning occurrence; a changed or reactivated warning appears again.

## Local users and Matrix devices

| # | Method and path                           | Request                                                                                                                          | Success                                  |
| - | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 1 | `GET /users`                              | Optional `search`, `includeDeactivated` (`true` or `false`, default false), `limit` (default 100, max 500), `offset` (default 0) | `200 { users, offset, limit, total }`    |
| 2 | `POST /users`                             | `{ username, password, displayName? }`; `username` is a localpart                                                                | `201 { user }` with an empty device list |
| 3 | `GET /users/:userId`                      | None                                                                                                                             | `200 { user }`, including `devices`      |
| 4 | `POST /users/:userId/password`            | `{ password, logoutDevices? }`; defaults to `true`                                                                               | `204`                                    |
| 5 | `POST /users/:userId/deactivate`          | `{ erase? }`; defaults to `false`                                                                                                | `204`                                    |
| 6 | `GET /users/:userId/devices`              | None                                                                                                                             | `200 { devices }`                        |
| 7 | `DELETE /users/:userId/devices/:deviceId` | Empty                                                                                                                            | `204`                                    |

User paths take an exact full local MXID. User lists are ordered by localpart;
search matches a literal substring of the MXID or display name (ASCII
case-insensitive). `total` counts the filtered set before offset and limit.
A summary has `userId`, `localpart`, `displayName`, `avatarUrl`,
`deactivated`, `isAdmin`, `deviceCount` and `sessionCount`. `isAdmin` indicates
membership in the configured allowlist; deactivated users still cannot sign in.
Each device has `deviceId`, `displayName` and `sessionCount`. Counts refer to
stored Matrix access-token rows, excluding separate admin sessions.

Creating an account issues no token and does not change the admin allowlist.
Password reset can revoke the account's Matrix devices and sessions. Deleting
a device uses the Matrix device deletion cascade. Deactivation clears Matrix
credentials and sessions, revokes all admin sessions for the account and
closes its event sockets. `erase` additionally requests Matrix account
erasure. The acting admin cannot deactivate their own account.

## Storage and log diagnostics

| # | Method and path | Request                                                                | Success                                                |
| - | --------------- | ---------------------------------------------------------------------- | ------------------------------------------------------ |
| 1 | `GET /storage`  | None                                                                   | `200 { storage: { store, media, filesystem, cache } }` |
| 2 | `GET /logs`     | Optional `after` (sequence, default 0), `limit` (default 100, max 500) | `200 { entries, nextAfter, droppedBefore }`            |

`store` and each of `media.local`, `media.remote` and `media.thumbnail` contain
`{ files, bytes }` for regular files. The scan skips symlinks and treats missing
subtrees as empty. It also counts the current flat upload layout and classifies
files in the shared cache directory using the cache index. Counts measure
logical file sizes at scan time; the cache counts omit unindexed files.
`filesystem` reports `{ totalBytes, freeBytes, availableBytes }` for the
store filesystem, or `null` if the store directory is absent. Available bytes
exclude filesystem reservations. `cache` contains the active `maxbytes`,
`remote.maxbytes` and `thumbnail.maxbytes` cap values (zero means unlimited).

Log entries are `{ seq, atMs, level, source, message }` in increasing sequence
order, strictly after `after`. The process retains at most 1,000 entries.
Reuse `nextAfter` for the next poll; it stays at the supplied cursor when no
entries are returned. `droppedBefore` is `null` until the first overwrite, then
the first retained sequence. If `after + 1` is lower than `droppedBefore`, those
older entries are no longer available. Start again from `after=0` after a
server restart. The log contains curated lifecycle, configuration reload and
admin sign-in/sign-out notices. It does not include passwords, tokens or raw
request data and is not a persistent audit trail.

## Request and error format

Send JSON objects on writes. Unknown fields are rejected. An empty request
in the tables accepts no body or `{}`. Percent-encode each path parameter as
one segment, including any slash that is part of the ID. Discovery uses
`Cache-Control: no-store`; other routes use `private, no-store`.

Errors have the JSON shape `{ "code": "...", "message": "..." }` with optional
`details`. Use the status and `code` for control flow; messages are for people.

| #  | HTTP status | Code                                                            | Meaning                                                                          |
| -- | ----------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 1  | 400         | `invalid_json`, `invalid_body`, `invalid_path`, `invalid_query` | Invalid request syntax or arguments                                              |
| 2  | 400         | `invalid_upgrade`                                               | Malformed WebSocket handshake                                                    |
| 3  | 400         | `invalid_config`, `admin_self_lockout`                          | Invalid settings or an edit that would remove the caller's admin access          |
| 4  | 400         | `invalid_user_id`, `cannot_deactivate_self`                     | A target must be a full local MXID, and self-deactivation is refused             |
| 5  | 401         | `unauthenticated`, `invalid_credentials`                        | No current admin session, or sign-in rejected without disclosing account status  |
| 6  | 403         | `origin_not_allowed`, `admin_disabled`                          | Origin policy refused the request, or no admin users are configured              |
| 7  | 404         | `not_found`                                                     | Unknown route or missing user, device, owned session or active warning           |
| 8  | 409         | `config_conflict`, `env_overridden`                             | Saved revision conflict, or the setting is controlled by an environment variable |
| 9  | 409         | `user_exists`, `user_deactivated`                               | The localpart is taken or password reset targets a deactivated account           |
| 10 | 413         | `payload_too_large`                                             | Body exceeds `server.maxrequestbytes`                                            |
| 11 | 426         | `upgrade_required`                                              | `/events` requires a WebSocket upgrade                                           |
| 12 | 429         | `rate_limited`                                                  | Too many sign-in attempts; honor `Retry-After` in seconds                        |
| 13 | 500         | `internal_error`                                                | Unexpected server error                                                          |
| 14 | 503         | `unavailable`                                                   | Server is draining                                                               |

Shared operator operations can also return their own codes, such as
`BAD_REQUEST` for invalid operator fields, `M_INVALID_PARAM` for an invalid
report filter or ID, `M_NOT_FOUND` for an unknown report, `TLS_DISABLED` when
managed TLS rotation is unavailable, or `LINK_*` for facade link errors. They
use the same error envelope and retain their operation's HTTP status.
