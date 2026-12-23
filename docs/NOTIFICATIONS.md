# Notifications and push gateways

## Notification history

Push rules evaluate live events, including encrypted envelopes, independently of
pusher registration or gateway delivery. `/sync` reports exact room/thread
notification counts. Public/private receipts clear only their applicable scope;
`m.fully_read` alone does not clear notifications. Encrypted mentions hidden in
ciphertext cannot contribute server-side highlights.

Both `/read_markers` and `/receipt/m.fully_read/{eventId}` save the private
fully-read account-data marker; `m.fully_read` does not accept a thread id.
Relations and thread summaries omit redacted relationships, ignored senders and
invisible events, including historical replies. Relation pages support `to` and
three-level `recurse` traversal; thread lists use the latest eligible reply.
Client events bundle reference IDs, the latest valid full replacement event and
thread summaries in `unsigned.m.relations`, including edits/references on the
latest thread reply. Original content is never replaced. Redacting the latest
edit restores the previous valid edit; redacting the original omits its edits.
Local duplicate annotations with the same sender, event type, target and key
return `400 M_DUPLICATE_ANNOTATION` until the earlier annotation is redacted.
Ignored users' ordinary timeline/search messages are hidden without suppressing
state or rewriting stored events.

`GET /_matrix/client/v3/notifications` lists the authenticated account's saved
decisions, newest first, with `from`, `limit` (default 50, maximum 100) and
`only=highlight`. Events use ordinary viewer-aware client rendering; ciphertext
is not decrypted. Redacted or withdrawn entries are not listed.

`[push] readretentiondays` defaults to 30; 0 deletes listing entries as soon as
they are read. Unread entries do not expire. Minimal projection facts remain so
late thread relations can reconcile exact counts and restore newly unread
entries without re-evaluating rules or issuing historical alerts. Retention
runs on startup, periodically and on receipts; listing only filters expired
entries and never deletes them. Zero-day receipt effects commit immediately.
This is separate from event storage and gateway delivery.

## What a push notification reveals

Full-format HTTP pushers receive visible event content, sender and available
room/profile names. Encrypted content remains ciphertext; communico never
decrypts it. A pusher requesting `event_id_only` receives IDs, priority, account
unread count and device routing/custom data, without content, names or tweaks.
Counts-only updates contain no event. See the
[E2EE disclosure table](PRIVACY.md#what-servers-can-see).
The configured gateway sees this payload; its provider sees what it forwards.
HTTPS does not hide the payload from the gateway.

## HTTP push gateways

Only HTTP pushers are supported; email registrations return a clear unsupported
error. Registration validates but never probes the gateway. Notify URLs require
HTTPS and `/_matrix/push/v1/notify`. The outbound policy checks every resolved
address; private gateways need an explicit allowed CIDR. `[push] cacerts`
adds PEM roots without disabling certificate/name verification. Redirects are
not followed. Requests are limited to 256 KiB, responses to 64 KiB, with a
10-second total request deadline.

Delivery resumes durable saved decisions after restart, independently of
federation enablement. At most eight stable pusher identities run concurrently,
with one request per identity even across registration replacement. Retry delays
use jittered exponential backoff bounded from 1 second to 1 hour.
`[push] deliverygiveuphours` defaults to 24 (0 expires immediately). Expiry stops
delivery attempts, not unread counts or notification history. Delivery is
at-least-once; a crash after acceptance may resend the same event ID.

Read/withdrawn events suppress pending alerts. Badge updates coalesce exact
joined-room/thread notification totals plus pending invites, including explicit
zero to clear badges. Logout, device/token revocation, account deactivation and
matching gateway `rejected` verdicts cancel the corresponding registration's
work. Invalid responses and HTTP/TLS errors retry; they never delete a pusher.

With F2 facades, `append=false` immediately removes matching app ID/pushkey
registrations for other accounts held at that ingress. Home applies the same
cross-account removal when it receives the original registration; its removals
return through each affected selected account's signed stream. An unseen old
pusher can still receive notifications during a partition until that exchange
finishes. Same-account registrations are exempt, and refresh/replay is not a new
replacement request. No unselected account's registration is sent to the facade.
