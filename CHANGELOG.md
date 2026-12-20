# Changelog

## [0.1.0] - 2026-12-20

Initial release of Communico, a self-hosted Matrix homeserver built on Deno and
native Turso SQLite storage (`libturso_ffi.so`).

### Feature

Communico 0.1.0 delivers a complete Matrix v1.1-v1.16 homeserver with native
per-room Turso databases, end-to-end encryption, server-to-server federation,
atomic backup and restore, single-facade roaming with managed LAN HTTPS and
fenced disaster recovery, an optional authenticated Admin HTTP API with live
`communico.toml` reload, and an optional browser Admin UI.

- **Matrix v1.1-v1.16 homeserver core & storage:** Native Turso SQLite store
  with per-room databases, full room rulebook and state resolution, classic
  `/sync` and simplified Sliding Sync (MSC3575), media storage with cache caps
  and thumbnails, URL previews, push notifications, delayed events, content
  reports, and atomic online/OpenPGP backup and offline restore (`32878667`,
  `9fb9b48f`, `bb57ea73`, `a11a21b8`, `de316756`, `03e13d3b`).
- **End-to-end encryption & federation:** Device keys, one-time/fallback key
  pools, cross-signing, key backup, to-device delivery, server-to-server
  federation with peer roster/blocks/pending approvals, server key verification
  and key-change policies, and durable outbox delivery.
- **Single-facade roaming, LAN HTTPS & disaster recovery:** Paired facade edge
  support with same-login roaming across home LAN HTTPS and public facade
  endpoints (managed ACME TLS, roaming access/devices/key-shares/sync-reset/
  to-device), fenced local restore with ordered replay and seal serialization,
  and Matrix hard logout on retired predecessor sessions (`acc4aab8`,
  `1b305182`, `b10fd9ec`, `8e41fa7f`, `97886ff8`, `4daf6823`, `262bc53c`,
  `11af136a`, `ae75ec51`, `a5dce2ce`, `de7347fa`, `bdf92a5a`, `2e35b818`,
  `871cb163`).
- **Optional Admin HTTP API v1 & live `communico.toml` reload:** Dedicated
  home-only `[admin.http]` listener (disabled by default for headless/swarm
  deployments), `[admin] users` Argon2id authentication with separate
  `HttpOnly; SameSite=Strict` cookie or Bearer sessions, strict Origin CSRF
  checks, WebSocket `/api/v1/events` live invalidation (`hello`/`4401`),
  single-source-of-truth `communico.toml` overlay writer with `Deno.watchFs` +
  `SIGHUP` live reload for runtime settings across all 162 leaves (with
  restart-bound settings tracked as restart-required until restart), per-admin
  media-cache warning dismissal, local user/device management, storage stats,
  redacted 1,000-entry log ring, and `docs/API-ADMIN.md` (`41c5e5cc`,
  `79ee76d6`, `313764d8`).
- **Optional Admin UI:** Independent SolidJS 2 + Vite 8 + Plain CSS browser
  console served optionally from `web/dist/` on `[admin.http]` covering
  Sign-in, Overview, live 162-leaf Settings, Users & Matrix devices,
  Federation, Facade & TLS, Rooms, Reports, Admin sessions, and Logs, verified
  with headless Chromium E2E and geometry probes (`770f3b5a`, `f8fb732e`,
  `9e9f2446`, `337ecafb`).
