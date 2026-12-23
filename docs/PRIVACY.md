# Encryption and privacy

## Room encryption settings

Communico's goal is end-to-end encryption as tight as Matrix allows.

Rooms created by local users use Megolm encryption by default. Spaces are
exempt because their content is state; server-notice creation has no public
exemption. Clients cannot bypass enforcement by claiming a server-notice type.
Local users cannot send plaintext non-state events into encrypted rooms,
except redactions, the standard in-room key-verification exchange and, by default,
standard relation-only reactions. A plaintext `m.reaction` must contain only
`m.relates_to`, with exactly `rel_type: "m.annotation"`, string `event_id` and
string `key`. Body text, extension fields and other relation shapes are not
reaction exceptions. Any reaction key string is legal, including text; this
policy does not prevent a malicious client encoding text in visible metadata.
State
remains plaintext. Local encryption downgrade/redaction is blocked while
unencrypted creation is disabled; remote events retain normal Matrix validity.

Administrators control four independent settings in `[encryption]`:

| # | Config name                            | Default | Effect when false                                                                                                          |
| - | -------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1 | `encryption.allowunencryptedcreation`  | `false` | Insert Megolm at room creation and protect local encryption state from downgrade/removal                                   |
| 2 | `encryption.allowunencryptedjoining`   | `true`  | Refuse local joins/knocks to known plaintext rooms; leave unknown remote plaintext rooms after joining and return an error |
| 3 | `encryption.allowunencryptedmessages`  | `false` | Refuse local plaintext non-state events in encrypted rooms, with the exceptions above                                      |
| 4 | `encryption.allowunencryptedreactions` | `true`  | Remove the relation-only reaction exception; reactions then follow `allowunencryptedmessages`                              |

Environment overrides are `COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDCREATION`,
`COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDJOINING`,
`COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDMESSAGES` and
`COMMUNICO_ENCRYPTION_ALLOWUNENCRYPTEDREACTIONS`. The planned Admin UI lists
"Accept unencrypted reactions" with the other encryption controls. Call reaction
extensions, polls and other plaintext event types gain no exception.
Strict remote join refusal
may briefly join before discovering the room's authoritative encryption state.
Interrupted cleanup remains durable and visible in federation-outbox review;
it retries through the federation sender. Existing members are not evicted.
The three `io.element.e2ee_forced.*` `/versions` flags reflect creation policy.

## What servers can see

**These are limits of the Matrix protocol and Matrix clients, not limitations
specific to Communico. Encrypting protocol-required cleartext would break
compatibility with other Matrix servers and clients.**

Matrix E2EE protects payloads that clients encrypt, not the whole protocol.
These limits apply even in an encrypted room. HTTPS protects transport, but
the receiving server can still read fields outside the encrypted payload.

"Our server" means your account's homeserver. "Room servers" means homeservers
participating in that room. Room data is also visible to users allowed to
receive it by [membership and history visibility][e2ee-history], including
new joiners or people peeking where permitted. Unencrypted does not mean
universally public.

In the table, **Protocol** means standard Matrix exposes the data;
**Client** means clients can avoid the disclosure. **Mixed** combines
client-encryptable payloads with protocol-visible fields or state media.

| #  | Limit    | Not hidden by room E2EE                                                                                                                                                     | Visible to whom                                                                                                                                                                                         | Matrix spec                                                                           |
| -- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 1  | Protocol | All room state: name, topic, avatar, members and membership changes, join rules, power levels, history visibility, aliases, and the encryption setting itself               | Our server and room servers; permitted readers. Invites/knocks can expose selected state before joining.                                                                                                | [State][e2ee-state], [stripped state][e2ee-stripped]                                  |
| 2  | Protocol | Space metadata and room hierarchy (`m.space.child`, `m.space.parent`)                                                                                                       | Our server and room servers; users allowed to discover the hierarchy. Spaces hold state, which Matrix does not encrypt.                                                                                 | [Spaces][e2ee-spaces], [no encrypted state][e2ee-no-state]                            |
| 3  | Protocol | Event sender, room ID, timestamps, event IDs, ciphertext size, encryption algorithm and session ID; device/sender-key fields when present                                   | Our server, room servers and permitted readers. Size means encrypted event size, not exact plaintext length.                                                                                            | [Event format][e2ee-events], [Megolm][e2ee-megolm]                                    |
| 4  | Protocol | `m.relates_to`: reply, thread, edit and reaction targets, relationship types, and reaction keys (emoji or any string), even when other payloads are encrypted               | Our server, room servers and permitted readers                                                                                                                                                          | [Relationships][e2ee-relations], [reactions][e2ee-reactions]                          |
| 5  | Mixed    | Redaction targets (`redacts`) must be clear; an optional client-supplied reason is also clear when sent                                                                     | Our server, room servers and permitted readers                                                                                                                                                          | [Redactions][e2ee-redactions]                                                         |
| 6  | Protocol | Typing notifications and public read receipts, including event/thread IDs and receipt timestamps                                                                            | Our server, room servers and room members. Private read receipts stay with our server and the sending user; they are not E2EE.                                                                          | [Typing][e2ee-typing], [receipts][e2ee-receipts]                                      |
| 7  | Protocol | Presence, last-active information and status messages, when sent                                                                                                            | Our server; interested remote servers and users sharing rooms                                                                                                                                           | [Presence][e2ee-presence]                                                             |
| 8  | Protocol | User profiles: display names, avatars and other published profile fields                                                                                                    | Our server; remote servers and users permitted to query them. Room membership also carries display names and avatars.                                                                                   | [Profiles][e2ee-profiles]                                                             |
| 9  | Mixed    | Account data (except values clients separately encrypt, such as secret storage); push rules                                                                                 | Our server and your own clients, not other room members merely because they share a room                                                                                                                | [Account data][e2ee-account], [push rules][e2ee-push], [secret storage][e2ee-secrets] |
| 10 | Protocol | Device lists, device names, public device/cross-signing keys and published one-time/fallback keys                                                                           | Our server; querying clients and remote servers receiving key/device information. Private keys are not published.                                                                                       | [Key distribution][e2ee-keys], [device federation][e2ee-devices]                      |
| 11 | Mixed    | To-device message contents unless the client Olm-encrypts them; sender, destination users/devices and routing type remain visible either way                                | Sending and receiving homeservers; the destination devices                                                                                                                                              | [To-device][e2ee-to-device], [Olm][e2ee-olm]                                          |
| 12 | Client   | URLs requested through server-side URL previews                                                                                                                             | Our server learns the URL, even if it came from an encrypted message                                                                                                                                    | [URL preview privacy][e2ee-previews]                                                  |
| 13 | Mixed    | Media and thumbnails uploaded without client-side attachment encryption; avatars and image packs have no standard encryption mechanism                                      | Uploading/serving servers and users able to retrieve the media. Encrypting the message alone does not encrypt its files; thumbnails need separate encryption too.                                       | [Attachments][e2ee-attachments], [media][e2ee-media], [image packs][e2ee-no-state]    |
| 14 | Protocol | Published room-directory entries: room IDs, names, topics, aliases, avatars and member counts                                                                               | The publishing server and anyone allowed to query its directory, without joining the listed room                                                                                                        | [Room directory][e2ee-directory]                                                      |
| 15 | Protocol | Push-notification routing and metadata sent to a push gateway                                                                                                               | Our server and the configured gateway; the provider sees what the gateway forwards. The notification format determines which fields are sent.                                                           | [Push notifications][e2ee-push]                                                       |
| 16 | Protocol | Connection IPs, request timing and traffic sizes                                                                                                                            | The servers you connect to and network observers (their view depends on transport/proxies). Room E2EE provides no traffic anonymity; it does not automatically give remote room servers your client IP. | [HTTP transport][e2ee-transport], [connection records][e2ee-connections]              |
| 17 | Mixed    | In-room key verification may be plaintext: fallback body, device/method negotiation, SAS/QR fields and cancellation reason are client-encryptable; the relation stays clear | Our server, room servers and permitted readers when the client sends plaintext. Communico retains this compatibility exception; these payloads are not all protocol-required cleartext.                 | [Verification][e2ee-verification]                                                     |
| 18 | Mixed    | Call-member and beacon-info state stays clear; call signaling, custom call reactions, poll votes and location payloads can be encrypted                                     | Our server, room servers and permitted readers can read state, not client-encrypted payloads                                                                                                            | [State][e2ee-state], [encryption][e2ee-megolm]                                        |

[Server-side search][e2ee-search] excludes encrypted rooms; clients must search
decrypted content locally. Access to encrypted events does not itself give a
reader the decryption keys, and recipients who receive keys can read the content.

Communico intends to explore its own protocol for some of these gaps later.
That longer-term direction has no promised coverage or dates.

[e2ee-history]: https://spec.matrix.org/unstable/client-server-api/#room-history-visibility
[e2ee-state]: https://spec.matrix.org/unstable/client-server-api/#types-of-room-events
[e2ee-stripped]: https://spec.matrix.org/unstable/client-server-api/#stripped-state
[e2ee-spaces]: https://spec.matrix.org/unstable/client-server-api/#spaces
[e2ee-no-state]: https://spec.matrix.org/unstable/client-server-api/#encrypted-image-packs
[e2ee-events]: https://spec.matrix.org/unstable/client-server-api/#room-event-format
[e2ee-megolm]: https://spec.matrix.org/unstable/client-server-api/#mmegolmv1aes-sha2
[e2ee-relations]: https://spec.matrix.org/unstable/client-server-api/#forming-relationships-between-events
[e2ee-reactions]: https://spec.matrix.org/unstable/client-server-api/#event-annotations-and-reactions
[e2ee-verification]: https://spec.matrix.org/unstable/client-server-api/#in-room-verification
[e2ee-redactions]: https://spec.matrix.org/unstable/client-server-api/#mroomredaction
[e2ee-typing]: https://spec.matrix.org/unstable/client-server-api/#typing-notifications
[e2ee-receipts]: https://spec.matrix.org/unstable/client-server-api/#receipts
[e2ee-presence]: https://spec.matrix.org/unstable/client-server-api/#presence
[e2ee-profiles]: https://spec.matrix.org/unstable/client-server-api/#profiles
[e2ee-account]: https://spec.matrix.org/unstable/client-server-api/#client-config
[e2ee-push]: https://spec.matrix.org/unstable/client-server-api/#push-notifications
[e2ee-secrets]: https://spec.matrix.org/unstable/client-server-api/#storage
[e2ee-keys]: https://spec.matrix.org/unstable/client-server-api/#key-distribution
[e2ee-devices]: https://spec.matrix.org/unstable/server-server-api/#device-management
[e2ee-to-device]: https://spec.matrix.org/unstable/client-server-api/#send-to-device-messaging
[e2ee-olm]: https://spec.matrix.org/unstable/client-server-api/#molmv1curve25519-aes-sha2
[e2ee-previews]: https://spec.matrix.org/unstable/client-server-api/#get_matrixclientv1mediapreview_url
[e2ee-attachments]: https://spec.matrix.org/unstable/client-server-api/#sending-encrypted-attachments
[e2ee-media]: https://spec.matrix.org/unstable/client-server-api/#content-repository
[e2ee-directory]: https://spec.matrix.org/unstable/client-server-api/#published-room-directory
[e2ee-transport]: https://spec.matrix.org/unstable/client-server-api/#api-standards
[e2ee-connections]: https://spec.matrix.org/unstable/client-server-api/#get_matrixclientv3adminwhoisuserid
[e2ee-search]: https://spec.matrix.org/unstable/client-server-api/#server-side-search

## Media privacy and caching

Authenticated client download/filename/thumbnail requests fetch foreign MXCs on
demand. The server learns the requested MXC, contacts its origin and possibly
its CDN, and retains the bytes. The origin/CDN normally sees our server's
address, not the user's, but request timing remains observable. Media need not
belong to any joined room. There is no timeline/sync prefetch.

Plain uploads, avatars and thumbnails remain readable to a serving server.
Client-encrypted attachments are cached as ciphertext, never decrypted or
thumbnailed as plaintext. Legacy unauthenticated routes serve local uploads and
their local thumbnails only: they never fetch or expose foreign cache entries.
Authenticated cache hits still obey current federation policy. Federation media
requests require a signature and serve only this server's uploads.

| # | Setting                                                                             | Behavior                                                                                                                                                                                                                           |
| - | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | `media.maxbytes`                                                                    | Per upload/download bound, 50 MiB by default. Downloads stream to unpublished disk files.                                                                                                                                          |
| 2 | `media.maxfetches`, `timeoutms`, `maxredirects`                                     | Four active cache fills, a 30-second remote deadline, at most five CDN redirects.                                                                                                                                                  |
| 3 | `egress.allowlist`, `media.blocklist`                                               | CDN URLs require CA-verified HTTPS. The outbound policy checks every hop, including the legacy CDN-specific `media.blocklist`. No client/federation credentials go to the CDN.                                                     |
| 4 | `media.cache.maxbytes`                                                              | Optional total cache cap; 0 means unlimited. Never removes local uploads or room data.                                                                                                                                             |
| 5 | `media.cache.remote` / `media.cache.thumbnail`                                      | Independent `maxagedays`, `unopenedday` and `maxbytes`; each defaults to 0 (off). Enabled conditions combine with OR; size caps evict least-recently-opened entries. Active serving leases are retained.                           |
| 6 | `media.cleanupseconds`                                                              | Cache maintenance interval, 3600 seconds. Cache partials/orphans and missing bytes are reconciled before cache use after restart.                                                                                                  |
| 7 | `media.maxpixels`, `maxdimension`, `thumbnailms`, `thumbnailworkers`, `maxvariants` | 32 million decoded pixels, 10000 pixels per side, five seconds per decoder worker, two active workers, 32 cached/in-progress thumbnail variants per media ID. New variants at the cap return 429; existing variants remain usable. |

### Outbound address policy

Federation, including discovery, key queries and media, and HTTP push use
`[egress] blocklist` and `allowlist`. Private and special-use addresses are
blocked by default. If your deployment federates or pushes over private
addresses, add only the trusted CIDRs to `egress.allowlist`. Matrix identity
server discovery currently only advertises a URL; it does not make requests.

Existing `media.allowlist` and `push.allowlist` values still work: they are
aliases added to the shared allowlist, so those exceptions now apply to all
server-to-server traffic. Startup warns when either alias is used. Legacy
`media.blocklist` and `push.blocklist` remain additional exclusions for CDN
Locations and push notifications respectively. The shared allowlist can
override those exclusions and `facade.homecidrs`, but never unspecified or
learned home addresses. The authenticated, home-initiated link uses its own
transport and is not subject to this policy. URL previews use separate CIDR
lists and also refuse learned home addresses.

### Thumbnails and cache cleanup

PNG/JPEG thumbnails use crop/scale without upscaling and always return static
PNG, including an APNG's default image. Animated generation, video and other
image formats are unsupported. The PNG/JPEG backend is pinned ImageScript
3.20.2 (pure TypeScript, MIT or AGPL-3.0-or-later). Decoder workers are killable;
compressed thumbnail inputs are bounded by the worker count and per-object byte
limit, independently of streamed original downloads. Workers run trusted codec
code with the server's permissions, not untrusted scripts.

Cache cleanup and size limits are all off by default: bytes are kept forever
unless an operator opts in. The dismissable unlimited-storage warning belongs
to the planned admin UI; it is not emitted as a log warning. See the complete
layered settings in `defaults/communico.toml`.
