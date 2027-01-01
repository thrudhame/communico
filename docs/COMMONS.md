# Commons portable delivery core

This is the signed-handoff and preliminary admission core, not a deployed
Worker or a replacement for Home/F1/F2 processing. It has no transport or
persistent store. It cannot promise durable custody on its own.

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
| 4 | Runtime persistence, not provided here             | Atomically recheck publication revision and validity, compare replay identity, and save original evidence, obligation and exact result before returning public success.                                                                                                                                                                                                                     |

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
outside the portable graph. No Worker implementation, persistence proof,
client-visible encrypted round trip or Cloudflare capacity claim is supplied
by this slice.
