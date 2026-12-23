# Development and testing

See [How Communico works](../HOW-IT-WORKS.md) for the architecture and
[Matrix versions](../MATRIX-VERSIONS.md) for the compatibility checklist.

## Run from source

For source development, run `deno task native` and `deno task build:web`
before `deno task start` in the project test environment.

## Checks

Run inside the named, authorized project test VM or dedicated project LXC on
agora specified by the execution plan:

- `deno task check`
- `deno task test`
- `sh hooks/pre-commit`

`deno task test` and the Complement image explicitly permit plaintext for
their conformance corpus. Dedicated encryption-policy consumers exercise the
shipped defaults, the eight create/join/message combinations and independent
reaction/message toggle combinations across the local writers.

## Complement

The Turso Complement runtime image, [runner](../complement/README.md) and
HTTP-only continuity helper are restored.
[complement/BASELINE.md](../complement/BASELINE.md) records the
2026-11-06 PST run: 59 failing tests (including parent/subtest entries), with
`TestUnrejectRejectedEvents` passing in its configured settings run. This is
recorded evidence, not an all-green conformance claim. Exclusion rationales
remain in [complement/blacklist.md](../complement/blacklist.md).

## Development notes

The former Doltgres implementation is preserved on `doltgres` at
`2d3944abaed7571fd8fe24a532860bd134a46d15`. Current integration tests live on
this branch under `tests/`.

Browser homeserver/native sync, home/VPS sync, store-image adoption, announce
digests and WebRTC/WebTransport are parked; Model B is a future expansion.
Parking does not change the browser's first-class homeserver expectation or
choose its storage engine.
