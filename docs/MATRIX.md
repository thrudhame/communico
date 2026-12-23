# Matrix clients and rooms

Communico supports the Matrix client-server and server-server APIs. See
[How it works](../HOW-IT-WORKS.md) for the Turso event store and private admin API.

## Client data and sync

E2EE server APIs cover device and one-time/fallback keys, durable to-device
delivery, device lists, federation, cross-signing and encrypted key backup.
Clients own encryption, private keys and decryption.

`/_matrix/client/versions` advertises v1.1 through v1.16, individually and
cumulatively. [MATRIX-VERSIONS.md](../MATRIX-VERSIONS.md) records the endpoint and
behavioral regression checklist, including optional-module exclusions. This is
not a claim that every Complement case passes; see the
[Complement baseline](../complement/BASELINE.md).

Native simplified sliding sync (MSC4186) is advertised as
`org.matrix.simplified_msc3575`. Clients use the authenticated
`POST /_matrix/client/unstable/org.matrix.simplified_msc3575/sync` directly,
without a sliding-sync proxy. It supports list windows, room subscriptions,
required state and independent E2EE, to-device, account-data, receipt and typing
extensions. Password login remains supported. The layered `slidingsync` settings
bound connections, retained positions, request sizes and poll timeouts; unknown
or expired positions return `M_UNKNOWN_POS` rather than silently resetting.

Element X Android 26.10.1 has been exercised against native sync with password
login, existing/empty/invited rooms, device verification, encrypted key backup,
encrypted messages and persisted history in both directions, device changes and
reconnection after a transport outage. This acceptance used a GrapheneOS x86_64
emulator and a second Matrix Rust SDK client, not a physical phone. It does not
cover OAuth/MAS, QR login or calls.

`/sync?use_state_after=true` returns state at the response's timeline end in
`state_after` (also when empty), not `state`. The default retains the legacy
state-before-timeline contract. Filters and lazy member loading apply to both.
The older `org.matrix.msc4222.use_state_after` query uses the same state cut and
returns `org.matrix.msc4222.state_after`; an explicit stable query wins.

## Delayed events

MSC4140 delayed events are off by default, like Synapse. Set
`delayedevents.maxdelayms` to a positive millisecond limit (for example 86400000
for 24 hours) and `delayedevents.maxperuser` to a positive pending-event limit
(default 100) to enable scheduling and the `org.matrix.msc4140` flag. Capabilities
publish both limits. Ordinary send/state routes accept `org.matrix.msc4140.delay`;
they return a `delay_id`, not an immediate event. Scheduling, heartbeat restart,
cancel and immediate-send management are durable across server restart. Disabling
new scheduling does not abandon previously scheduled work.

Delayed delivery rechecks current room authorization and encryption policy.
Another sender's published change to the target state cancels a pending command;
the owner's own state updates do not cancel its delayed call leave. List/get
require the owner's authentication. Cancel/restart/send accept the unguessable
delay ID as a bearer credential, as current Synapse does, so clients must keep it
private. The shared access logger redacts these path credentials.

## Room tags and filters

Room tags use the standard tags API and the same private `m.tag` room account
data clients can read and write directly. Tag changes wake incremental sync.
Stored and inline sync filters support room and sender inclusion/exclusion,
type globs, URL matching, state, presence, ephemeral and account-data selection.
Filtered events still advance stream tokens; E2EE control streams and unread
counts are not content-filtered.

## OpenID

OpenID tokens are distinct, expiring credentials issued through the own-user
`openid/request_token` API. Third parties can call federation `openid/userinfo`
with that token, without a federation signature. The tokens cannot authorize
client APIs. `openid.tokenseconds` controls their lifetime (default 3600 seconds);
account deactivation revokes them.

## Jump to date

Authenticated client and signed federation `timestamp_to_event` support inclusive
jump-to-date searches. Remote hits are verified and imported as usable history
anchors, so clients can request context and paginate earlier events without
turning old history into new sync traffic. Timestamp ties follow causal order,
not untrusted remote depths. Forward pagination fills from held newer boundaries
and crosses only proved event edges; unavailable connections remain resumable gaps.

## Knocking

Local users can knock on rooms whose join rule allows it. `/sync` exposes only
`rooms.knock` prejoin state, not a joined timeline. Acceptance is a normal
invitation; the client chooses whether to join. A repeated knock updates its
reason and rechecks the resident's current state. Reasons, profiles and prejoin
state are plaintext Matrix metadata, even in encrypted rooms.

Unknown remote knocks are allowed under strict encryption joining policy:
stripped state is not authoritative proof of encryption. The subsequent join
still enforces that policy. Remote knock attempts and retractions survive restart;
ambiguous responses retry the same signed event. Knock reconciliation/retraction
uses `federation.refusedmillihours`, with expired work retained in outbox review
for explicit retry. Existing invite rejection jobs remain nonexpiring. Remote
kick/ban notification is not guaranteed by Matrix; unproven terminal events do
not become membership truth on the knocker's server.

## Restricted rooms and invitations

Restricted rooms support local and federated joins based on current membership
in an allowed room. An invite bypasses that condition; leaving the allowed room
after authorization does not evict an existing member. The authorizing resident
must have a joined user with invite power and countersigns the join. A local
user can obtain that authorization from another resident even when our server
already participates. Authorizer signatures are verified on every remote
receipt path, not trusted because a signature entry exists.

New rooms use Synapse-compatible invite defaults: `public_chat` requires power
50, while `private_chat` and `trusted_private_chat` use 0. An explicit preset
wins; otherwise public visibility selects `public_chat`, and private/default
visibility selects `private_chat`. Explicit power-level overrides and initial
state still win. Existing rooms keep their stored power levels.

## Room server ACLs

Current published `m.room.server_acl` state gates inbound room events, typing,
receipts and room-scoped federation reads/membership requests. A denied room
does not block other rooms or non-room device/to-device traffic in a mixed
transaction. Requests and history fetches never contact a denied room peer;
known ACLs also prevent initiating participation when our server is denied.
Events and room EDUs still go to denied peers that remain resident, following
Matrix's delivery recommendation. Room ACLs do not govern media requests.

## Calls and account inspection

Authenticated `GET /_matrix/client/v3/voip/turnServer` returns `{}` until
`turn.uris` and credentials are configured. Use `turn.secret` for expiring
coturn-compatible HMAC credentials or `turn.username`/`turn.password` for static
credentials. The secret takes precedence. `turn.ttl` is seconds (default 3600;
0 disables credentials). This advertises an external TURN service, not a daemon.

`matrixrtc.livekitserviceurl` advertises an external LiveKit authorization
service through both well-known `org.matrix.msc4143.rtc_foci` and authenticated
`/_matrix/client/unstable/org.matrix.msc4143/rtc/transports`. Empty (default)
disables discovery and its versions flag. Configure `wellknown.client` as usual
for public well-known. For example, set the service URL to
`https://rtc.example/livekit/jwt`; configure that service with the actual SFU
URL and credentials, and make this server's existing OpenID userinfo endpoint
reachable from it. No SFU or JWT service is bundled. This is the legacy
`livekit_service_url` transport for Element Call compatibility mode, not the
new URL-only token proxy. Standalone JWT-service authorization has its upstream
room-membership limitations; deploying it is an operator trust boundary, not
homeserver room authorization. Keep the service's allowed homeservers explicit.

`GET /_matrix/client/v3/pushrules/global/` returns the caller's global rule set.
Client `admin/whois/{userId}` permits self-inspection or a requester explicitly
listed by full local Matrix ID in `admin.users` (default empty). It returns
devices and active token sessions with empty `connections`: no IP, user-agent
or last-seen history is recorded. Public support contacts grant no privileges;
the private admin Unix socket's authorization is unchanged.

## Account deactivation

Account deactivation accepts `erase: true`: local readers who gained visibility
only afterward receive room-version-pruned copies, while earlier visibility is
preserved. This is not physical deletion, a federation erasure request or a set
of redaction events. Private account data and stored filters are cleared too.

## Room previews and public profiles

Room previews support the stable room-summary URL and both historical
`im.nheko.summary` URLs through the same visibility and discovery owner.
Extended profiles advertise `uk.tcpip.msc4133.stable` for older client gates.

Public profiles support namespaced custom JSON fields and `m.tz`, with per-field
GET/PUT/DELETE and `m.profile_fields` capability discovery. Keys are at most 255
UTF-8 bytes; the whole profile must remain below 64 KiB. Custom null values are
retained until DELETE. Only display names and avatars enter room membership.
Avatar and timezone values must be strings but are otherwise accepted verbatim,
matching Synapse's permissive default. Use DELETE to remove an avatar field.
