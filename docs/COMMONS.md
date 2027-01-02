# Commons durable delivery

The portable signed-handoff/admission core is used by a browser ESM Worker
and one SQLite Durable Object per configured logical Matrix server.
This delivery increment is not a replacement for Home/F1/F2 processing.
The Home sender has an injected coordinator; live Home composition and
client-visible incoming application are not enabled by this increment.

## Outgoing frozen transactions

`createSignedJob(signer, { destination, txnId, body })` retains the sender's
exact body string and `PUT /_matrix/federation/v1/send/<encoded txnId>` target.
It uses the same `signFederationRequest` helper as the direct federation client.
Destination, transaction ID and body are captured before signing awaits, so
caller mutation cannot change the returned signed bytes. The shared outbound
builder lives in `federation/transaction-request.ts`; it rejects empty/dot IDs
and invalid URI encoding before signing. The job contains Authorization, not
the reusable signing key or a dispatch URL.
The direct client's outbound policy, TLS discovery, ACL checks and cancellation
remain with that client.

`validateSignedJob` returns only job fields. `signedJobDigest` identifies the
exact private handoff, including body whitespace and Authorization. A private
`HandoffReceipt` is not a Matrix result; only `matrixResult(200, body)` validates
a remote `pdus` response through the existing `sendVerdicts` parser.

## Receiving

The runtime must supply a trusted `AdmissionContext` from authenticated Home
publications, never from the public transaction body. Peer entries contain the
authorized server name, original signed key document, acquired time and effective
validity. That validity cannot exceed the signed document or the existing
seven-day acquisition horizon. Room scopes contain explicit room/version,
post-ACL allowed transport origins, revision and validity.

| # | Operation                                          | Contract                                                                                                                                                                                                                                                                                                                                                                                    |
| - | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | `authenticateTransaction(context, txnId, request)` | Validate a PUT with exactly one nonempty encoded segment under the send prefix, decoded once to txnId. Reject malformed escapes, raw extra segments, fragments and unstable dot segments. Authenticate the exact original target and query, not the outbound builder's spelling. Enforce byte cap, trusted peer key, destination, signature and transaction envelope. No room children run. |
| 2 | `replayResult(authenticated, saved)`               | Compare authenticated `(origin, destination, txnId)` and SHA-256 replay identity. A verified matching retry returns the saved actual result even if fresh room evidence is no longer available. A conflict fails.                                                                                                                                                                           |
| 3 | `stageAdmission(authenticated)`                    | For new work only, require fresh room scopes and run the existing room receipt verifier with the extracted event-key resolver. Produce a versioned staged obligation, not applied room state.                                                                                                                                                                                               |
| 4 | `CommonsStore.saveAdmission`                       | In one synchronous storage transaction, recheck publication revision and validity, compare replay identity, and save original evidence, obligation and exact result before returning public success. Replay identity and actual verdict survive payload reclamation.                                                                                                                        |

Replay identity uses the existing `transactionReplayCanonical`: only the outer
transaction composition timestamp is omitted, and only after full signature and
envelope authentication. Original signed bytes, Authorization and acquisition
evidence remain separate. URI spelling and query remain in the replay identity;
lowercase escapes and signed queries from peers are not normalized or rejected
merely for differing from the outbound builder. Old transaction timestamps are not rejected merely
because a frozen job waited offline; freshness applies to key and room evidence
at the admission cut.

The existing transaction parser limits each envelope to 50 PDUs and 100 EDUs.
The runtime supplies `maxBytes`; the core checks body, target and Authorization sizes
individually against it. The HTTP adapter must bound reads before parsing.
Unavailable required key/scope evidence is retryable (`503`). A known invalid
event with a computable ID receives its own error; other valid events may stage.
Hash mismatches use normal redaction and unsigned fields are stripped.

The obligation retains verified event IDs and normalized PDUs only for later
Home processing. It retains durable EDUs, including direct-to-device, device-list
and signing-key updates, at their original transaction indexes. Typing and
presence are not durable. Home must independently verify the original evidence,
resolve dependencies, perform room authorization/state resolution, and route
EDUs through the normal owners with their normal logical deduplication. Nothing
here publishes staged PDUs to clients or records a Home applied position.

## Portable boundaries

`canonical-json.ts`, `federation/key-document.ts`,
`federation/request-evidence-verify.ts`, `federation/event-key-resolver.ts` and
`room/event-signature.ts` hold the actual shared implementations. Resident
compatibility wrappers retain Matrix HTTP errors and native acquisition/capture
outside the portable graph. `commons/build.ts` bundles the production entry with
esbuild 0.28.2 for browser ESM and checks its graph for host-runtime and lab
dependencies. `tests/integration/commons/lab.ts` is a separate bundle; no
test hop, loopback peer configuration or injected faults enter production.

## Private Home wire contract

Configure distinct `SERVER`, `FEDERATION_HOST`, `PRIVATE_HOST`, full-certificate
SHA256 `HOME_PIN` (64 hex digits, not an SPKI pin), and `GENERATION`. The object
name is `SERVER`; its durable server, generation and certificate pin must match
on every activation. Changing these requires an explicit migration, not a new
empty queue. Do not rename the Worker script with live retained work.

Only `https://PRIVATE_HOST/_communico/commons/v1/<operation>` accepts private
operations. Requests are POST JSON with `generation: GENERATION`; `status` also
supports GET with `X-Commons-Generation: GENERATION` and no body. Cloudflare
must supply trusted `cf.tlsClientAuth` metadata with `certPresented === "1"`,
`certVerified === "SUCCESS"`, `certRevoked === "0"` and the enrolled fingerprint.
No HTTP header proves identity. The public Worker never exports the object stub.
Private traffic on either public hostname is forbidden.

| # | Operation | Request fields beyond `generation`                                                                                                                                                                        | HTTP 200 response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| - | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | `publish` | `publication: {revision,home,peers,rooms,routes}`. `home` and each peer are `{server,doc,fetched,until}`; rooms are `RoomAdmissionScope`; routes are `{server,host}`.                                     | `{revision}`. Full replacement only; rollback and changed equal revisions fail, identical replay succeeds.                                                                                                                                                                                                                                                                                                                                                                                           |
| 2 | `submit`  | `job: SignedJob`, `digest`. Identity is `(destination,txnId)`; digest is `signedJobDigest(job)`, SHA256 of the canonical JSON containing all exact job fields, including original body and Authorization. | `{kind:"commons-handoff",version:1,destination,txnId,digest}` only after persisted custody and awaited durable wake coverage. This is not a Matrix answer.                                                                                                                                                                                                                                                                                                                                           |
| 3 | `result`  | `destination,txnId,digest`                                                                                                                                                                                | `{destination,txnId,digest,state,result}`. States: `pending`, `attempt`, `answered`, `refused`, `settled`. Only answered has validated `{status:200,body:{pdus}}`. Refused adds a positive safe integer `attempt`, distinct from the pairing generation.                                                                                                                                                                                                                                             |
| 4 | `settle`  | Same exact identity and digest as `result`                                                                                                                                                                | Same shape as `result`, now `state:"settled",result:null`. Requires an answered result; repeated settlement is idempotent. A retained tombstone prevents any retransmission.                                                                                                                                                                                                                                                                                                                         |
| 5 | `pull`    | No cursor                                                                                                                                                                                                 | `{generation,completed,items:[{position,obligation}]}`. At most one complete staged obligation, starting at the durable completed prefix. The issued position is persisted before returning.                                                                                                                                                                                                                                                                                                         |
| 6 | `ack`     | `through`: previously issued next contiguous position                                                                                                                                                     | `{completed}`. Duplicate old ACKs succeed. Unissued positions and gaps fail. Only the completed payload is reclaimed; a concurrent arrival and the replay identity/result survive.                                                                                                                                                                                                                                                                                                                   |
| 7 | `status`  | No extra fields                                                                                                                                                                                           | `{generation,heads:[{destination,txnId,state,due,attempt}],received,completed,issued,payloadBytes,alarm,budgets,publication}`. `budgets` contains actual numeric `transaction,private,obligation,response,stored` byte limits; `publication` is null before first publication, otherwise `{revision,digest}` with SHA256 of canonical validated publication JSON. Use for startup rollback detection and sender byte selection. No signatures or payloads. Reconnect repairs uncertain alarm arming. |
| 8 | `resume`  | `destination,txnId,digest,attempt`                                                                                                                                                                        | Same shape as `result`. Only the exact currently refused attempt can release its parked head. Duplicate/older released tokens only read current state and repair the alarm. Future or malformed attempts fail. The grant revalidates retained bytes, digest and current Worker budgets.                                                                                                                                                                                                              |

Errors are bounded JSON `{errcode,error}` without signed material. Bad JSON,
digest/identity conflicts, revision rollback and stale generations use 400;
unauthorized Home identity uses 403; unknown routes use 404; oversized reads
use 413; missing/stale evidence or storage/alarm failure uses 503. Public Matrix
authentication errors retain the portable core's 401/403 dispositions. A Home
must retain its frozen job after a missing/failed handoff response and resubmit
the same bytes. Fetch results by exact identity, not a global result cursor.

Publication routes are exact DNS hostnames for HTTPS port 443, not URLs or IPs.
Jobs are authenticated with Home's published signing key before first custody.
Existing exact jobs remain discoverable and idempotent after key rollover.
Each attempt reads the current authorized route; no redirect is followed.
Only a parsed Matrix 200 advances that destination's head. A permanent refusal
remains visible and holds subsequent IDs; transient/ambiguous failures retry the
identical signed request with capped exponential backoff. Independent heads
dispatch in indexed pages of at most six outgoing connections per alarm.
The awaited wake covers both leased and unleased work before dispatch; one
publication read resolves each page's current routes. Every started attempt
is joined before an infrastructure failure propagates. Parsed peer results
are reserialized and checked again, since compact JSON numbers can expand.
Persisted leases and attempt generations fence stale
responses; scheduling and awaited alarm updates share one serialization gate,
but that gate never covers remote fetches. No queue means no delivery alarm.
Non-200 disposition is decided before reading any body. Even an oversized,
broken or uncancellable 403 body parks the head; body cancellation is best effort.

## Budgets and operation

`commons/wrangler.jsonc` declares the static SQLite migration and all required
bindings. Its empty identity fields intentionally fail closed until enrolled.
Use the logical domain for `/.well-known/matrix/server`, the delegated
federation hostname for standard signed PUTs and `/_matrix/key/v2/server`.
Never serve an expired Home-signed key document.

Defaults explicitly budget 1 MiB per public transaction, 8 MiB for private
wrappers, 6 MiB per retrievable obligation, 64 KiB per peer result and 64 MiB
of live serialized payloads. Stream reads enforce limits even without a valid
Content-Length. Obligation and job payloads are ordered 1 MiB binary pieces,
reassembled before UTF-8 decoding; metadata and retained replay/tombstone rows
are separate. The private wrapper budget must exceed the obligation budget
by at least 4096 bytes. A payload that cannot be pulled back is never admitted.
Before custody, the exact public Matrix reply and complete private obligation
wrapper (including generation and stream positions) must fit their budgets.
Outgoing custody reserves its receipt and the full bounded peer reply inside
the exact private result wrapper. A small deployable response budget can refuse
work before commitment, never commit an answer that cannot be serialized.
The admission core exposes `freshUntil`, the minimum horizon of request keys,
event keys and room scopes actually consumed. The commit rechecks this horizon
and publication revision, not unrelated expired peers, rooms or the Home key.
The original runtime-exposed signed target is retained, including a bare `?`.
Routing uses URL authority, not a required Host header; HTTP/2 `:authority` needs
no synthetic Host. Due heads use the due index and leases use an exact indexed
destination/sequence/generation guard.
Both due ordering and its index use `(due,seq)`; head updates also select by
destination and sequence. `status` adds `activeHeads` (total active count) and
`headsTruncated`. Fixed progress, budget and publication fields always fit;
head details form a byte-bounded, increasing-sequence prefix selected through
the head index without loading results or all heads. A truncated summary is
not evidence that another job is absent: Home uses exact result lookup for
every retained job.
There is no automatic eviction of accepted work. Metadata/replay retention,
Cloudflare billing/CPU limits and production domain reachability have not
been measured by this lab; operators must provision and monitor them.

All following commands run only inside `communico-commons` on `ark`, from
`/home/tester/otk/src`, with `TMPDIR=/home/tester/otk/tmp` and
`/home/tester/otk/commons-bin` prepended to PATH:

```sh
deno test -A tests/commons*.test.ts
deno check api/engine/commons/ commons/
deno run -A commons/build.ts
COMMONS_EVIDENCE=/home/tester/otk/b-evidence deno run -A tests/integration/commons/run.ts
sh hooks/pre-commit
```

The runner uses pinned celld 0.6.3, two `dev --no-watch` processes and separate
durable roots outside the source tree. It withholds the first committed
success, restarts both processes without `--clean`, observes an identical
signed retry, the actual event verdict, one staged event/device obligation,
ordered next-ID delivery and independent destination progress. It also tests
issued-prefix races, replay after ACK, real storage refusal/recovery, wrong or
absent certificates, stale pairing, public isolation and empty-queue alarms.
The same lab drives a real Home store and local operator socket through an
oversized 403, a Worker restart with a reduced body limit, explicit release,
a lost release reply and a blocked Home restart below capacity. It observes
the original signed request's successful 200, local settlement/ACK and the
following ID at the second celld. GNU `timeout --kill-after=5s 180` owns each
process group; stop joins its status and drains both pipes. Permanent process
tests also exercise ordinary TERM and stubborn descendants.
This lab requires Linux and Python 3. A checked `PR_SET_CHILD_SUBREAPER` guard
is timeout's direct child and reaps adopted descendants through `ECHILD`,
remaining alive after the target exits so timeout can still escalate.
Spontaneous exit with live children sends TERM once to the guard's own
verified timeout group. This covers same-group descendants, not programs
that deliberately escape into another session/group. Commands and arguments
remain separate; no shell command is constructed. Finite fixtures cover a
responsive parent with a stubborn child, spontaneous parent exit, normal
nonzero/signal status, and completed stdout/stderr drains.
Its loopback TLS proxy verifies a real client certificate and rebuilds headers
for an isolated random per-instance hop. That hop and HTTP transport are
lab-only. `facadeTls` supplies certificates; Commons uses their full-certificate
fingerprint, not that helper's existing Facade SPKI pin.
The households have independent TLS fixtures, certificate pins and pairing
generations. Each authenticates with its own credential; cross-household,
wrong and absent credentials are rejected with the target server CA in use.
The interposed transport checks the approved target hostname, and collected
second/concurrent obligations assert their actual transaction IDs.

`tests/commons-worker.test.ts` and `tests/integration/commons/storage.ts` provide
deterministic SQLite state-transition and injected platform-failure checks.
Reuse these and `tests/fixtures/commons.ts` for later Home integration, but
continue applying staged children through the normal Home owners. A successful
lab run proves edge delivery and recoverable staging, not Home application,
decryption, stock-client interoperability, live deployment or Cloudflare parity.

## Home sender persistence

Home integration is split from the portable Worker. `commons-home/mod.ts`
exposes the durable binding, archived publications and injected sender
coordinator. Live TLS/configuration composition and incoming application are
separate increments; this sender module alone does not enable Commons.

Bind Home, its private HTTPS origin, pairing generation, certificate identity
and destinations before starting the ordinary federation sender. Pass the
coordinator's dispatch and settlement hook through `startFederationServices`,
plus the bound transaction capacity. Await `ready` at startup; call `reconcile`
on reconnect and publication/progress hints. Stop the sender, then the
coordinator. No private request runs inside a database transaction.

The signed job is stored before submission and reused byte-for-byte after
ambiguous custody, restart or signer rotation. A custody receipt is not a
remote verdict. Only an identity-checked remote HTTP 200 enters the normal
verdict parser. Settlement, frozen-batch completion and peer success share
one server transaction. A separate durable ACK drain runs even when the
outbox is empty.

Operator review includes pending local PDUs and reliable EDUs, retained
PDUs, per-job receipt/result/ACK/refusal state and event-error counts.
It never prints signed bodies, Authorization or private evidence.
`transaction-capacity-mismatch` parks local work without submitting a
truncated envelope or advancing peer backoff. Ordinary wakes recheck after
repair. Refused heads remain parked without repeated submissions.

### Explicit refusal recovery

Upgrade the Worker first, then Home (server schema 93). An older Worker can
leave a visible refusal without an attempt number: Home permits only an exact
read-only refresh to learn the number after upgrade. It never guesses one.
The Home coordinator is still injected; live scheduling/composition belongs
to increment E and is not enabled by this recovery support alone.

Inspect the local operator status and copy the exact refused coordinates:

```sh
deno task federation-outbox -- list <destination>
deno task federation-outbox -- resume <destination> <txnId> <digest> <attempt>
```

The command reports `resume queued`, not sent. The durable approval is consumed
by the next coordinator reconciliation, including startup; the normal sender
wake also remains in place. Generic retry, prune, route changes, reconnect and
restart never authorize release. A local block prevents approval or a new
grant, but cannot revoke custody already granted to the Worker.

Approval applies only to that ID, digest and refusal number. Lowered body or
private-request budgets preserve permission without sending; an exact bounded
result read can still discover a release whose response was lost. Confirmed
pending/attempt/200 clears permission atomically. A new refusal requires a new
approval. Last-observed refusal history survives handoff, settlement and ACK,
so stale or regressed replies cannot park or authorize the same attempt again.
Timeouts and malformed/lost private replies preserve the outstanding intent.

`pdu-data-unavailable` identifies pending rows whose actual room data is
missing, independently of capacity. It survives restart, does not create an
empty successful association or a peer refusal, and clears after a fresh
read of that exact queue incarnation or removal.

Commons-bound frozen associations survive retry, prune and expiry, including
the interval before signing. Explicit room unlink still deletes its outbox
rows: an ungranted selection is retired, while a possibly submitted job
retains exact retirement identities so settlement cannot consume a recreated
room's rows. Binding, publications, jobs, incoming/child placeholders and
retirement receipts are retained by backup.
