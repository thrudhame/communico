// tests/room-schema-v19.test.ts — item 4: room schema 18 -> 19 migration
// reconstructing evidence-auth waits for provably incomplete rejected evidence
// while vetoing unverifiable, genuine negative, malformed, cyclic and bad-
// provenance records across both v11 and v12.
import { assert, assertEquals } from '@std/assert';
import type { Pdu } from '#engine/pdu.ts';
import { openRoom, roomSchema } from '#engine/room/index.ts';
import { migrateEvidenceWaits } from '#engine/room/migrate-evidence-waits.ts';
import { ingestRemote } from '#engine/room/remote.ts';
import { registerRoom } from '#engine/server/registry.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { recoverRoomWaits } from '#engine/server/startup.ts';
import type { Conn } from '#engine/store/db.ts';
import { openStore } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/index.ts';
import { authAt } from './fixtures/auth.ts';
import { genesis } from './fixtures/genesis.ts';
import {
  fakeFetcher,
  fakeKeyResolver,
  makeRemoteServer,
  remoteEvent,
} from './fixtures/remote.ts';
import { historicalRoomSchema } from './fixtures/room-schema-history.ts';

const cfg = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});

const v18Schemas = {
  room: historicalRoomSchema(18),
  server: serverSchema,
  tenant: tenantSchema,
};

const v19Schemas = {
  room: roomSchema,
  server: serverSchema,
  tenant: tenantSchema,
};

async function currentKeyId(
  room: Awaited<ReturnType<typeof openRoom>>,
  type: string,
  stateKey = '',
): Promise<string> {
  return await room.tx(async (tx) => {
    const stay = (await tx.segments.openStay())!;
    const group = (await tx.state.current(stay.id))!;
    const id = await tx.state.groupKey(group, type, stateKey);
    assert(id !== null, `missing ${type}/${stateKey}`);
    return id;
  });
}

async function seedV18Room(dir: string, version: '11' | '12', roomId?: string) {
  const store = await openStore(cfg(dir), { schemas: v18Schemas });
  const g = await genesis(store, { version, roomId, joinRule: 'public' });
  await registerRoom(store, g.roomId);
  const peer = await makeRemoteServer('remote.test');
  const user = '@rudy:remote.test';
  const keys = fakeKeyResolver(peer);
  const deps = {
    self: 'test',
    keys,
    fetcher: fakeFetcher({}).fetcher,
    limits: { waitMs: 0, limit: 100, budgetMs: 8000 },
    ungroundedMs: 60_000,
  };
  const join = await remoteEvent(g.roomId, peer, version, {
    type: 'm.room.member',
    sender: user,
    state_key: user,
    content: { membership: 'join' },
    prev_events: [g.tipId],
    auth_events: await authAt(
      g.room,
      {
        type: 'm.room.member',
        sender: user,
        state_key: user,
        content: { membership: 'join' },
      },
      g.tipId,
    ),
    depth: 10,
    origin_server_ts: 100,
  });
  const out = await ingestRemote(g.room, [join], peer.name, deps);
  assertEquals(out[0].outcome, 'accepted');
  const joinRulesId = await currentKeyId(g.room, 'm.room.join_rules');
  return {
    store,
    g,
    peer,
    user,
    keys,
    deps,
    joinId: join.event_id!,
    joinRulesId,
  };
}

async function seedLegacyRejectedEvidence(
  room: Awaited<ReturnType<typeof openRoom>>,
  pdu: Pdu,
  opts: {
    origin: string;
    receivedTs: number;
    rule: string | null;
    reason?: string | null;
    kind?: 'event' | 'history';
  },
) {
  const id = pdu.event_id!;
  await room.tx(async (tx) => {
    await tx.events.insert(id, pdu);
    await tx.events.setStatus(id, {
      standing: 'rejected',
      grounding: 'evidence',
      origin: opts.origin,
      received_ts: opts.receivedTs,
    });
    await tx.changes.append(opts.kind ?? 'event', id, {
      standing: 'rejected',
      reason: opts.reason === undefined ? 'auth' : opts.reason,
      rule: opts.rule,
      type: String(pdu.type),
      state_key: pdu.state_key ?? null,
      sender: String(pdu.sender),
      depth: pdu.depth,
      origin_server_ts: pdu.origin_server_ts,
      ...(opts.kind === 'history'
        ? { segment: null, offset: null }
        : { stay: null, offset: null }),
      grounding: 'evidence',
      origin: opts.origin,
    });
  });
}

Deno.test('4 v18->v19: repairs missing-ancestor chain (v11 & v12), preserves grounded rejection and receipt times, drains idempotently', async () => {
  for (const version of ['11', '12'] as const) {
    const dir = await Deno.makeTempDir();
    try {
      const s = await seedV18Room(
        dir,
        version,
        version === '11' ? '!mig-chain-v11:test' : undefined,
      );
      const baseAuth = version === '11'
        ? [s.g.createId, s.joinRulesId]
        : [s.joinRulesId];
      const rule22 = version === '11' ? '2.2' : '3.2';
      const rule23 = version === '11' ? '2.3' : '3.3';

      const m1 = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'm1' },
        prev_events: [s.joinId],
        auth_events: [...baseAuth, s.joinId],
        depth: 20,
        origin_server_ts: 200,
      });
      const m2 = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'm2' },
        prev_events: [m1.event_id!],
        auth_events: [...baseAuth, m1.event_id!],
        depth: 21,
        origin_server_ts: 210,
      });
      const m3 = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'm3' },
        prev_events: [m2.event_id!],
        auth_events: [...baseAuth, m2.event_id!],
        depth: 22,
        origin_server_ts: 220,
      });
      // Legacy grounded rejected live child (must stay grounded rejected!).
      const legacyRejectedChild = await remoteEvent(
        s.g.roomId,
        s.peer,
        version,
        {
          type: 'm.room.message',
          sender: s.user,
          content: { body: 'pre-upgrade grounded rejected' },
          prev_events: [s.joinId],
          auth_events: version === '11'
            ? [s.g.createId, m3.event_id!]
            : [m3.event_id!],
          depth: 23,
          origin_server_ts: 230,
        },
      );

      // Seed m2 (rule 2.2/3.2 because m1 missing) and m3 (rule 2.3/3.3 because
      // m2 rejected), with no waits (v18 legacy state!).
      await seedLegacyRejectedEvidence(s.g.room, m2, {
        origin: 'v18-peer.test',
        receivedTs: 111111,
        rule: rule22,
      });
      await seedLegacyRejectedEvidence(s.g.room, m3, {
        origin: 'v18-peer.test',
        receivedTs: 222222,
        rule: rule23,
      });
      // Seed pre-upgrade grounded rejected live child using m3.
      const legacyOut = await ingestRemote(
        s.g.room,
        [legacyRejectedChild],
        s.peer.name,
        s.deps,
      );
      assertEquals(legacyOut[0].outcome, 'rejected');

      await s.store.close();

      // Upgrade to v19!
      let store = await openStore(cfg(dir), { schemas: v19Schemas });
      let room = await openRoom(store, s.g.roomId);
      assertEquals(
        await (await store.room(s.g.roomId)).query(
          "SELECT v FROM meta WHERE k='schema_version'",
        ),
        [{ v: String(roomSchema.version) }],
      );
      await room.tx(async (tx) => {
        const w2 = await tx.waits.of(m2.event_id!);
        assertEquals(w2, [{
          missing: m1.event_id!,
          waiting: m2.event_id!,
          kind: 'evidence-auth',
          since: 111111,
          expires: null,
          state: 'pending',
        }]);
        const w3 = await tx.waits.of(m3.event_id!);
        assertEquals(w3, [{
          missing: m2.event_id!,
          waiting: m3.event_id!,
          kind: 'evidence-auth',
          since: 222222,
          expires: null,
          state: 'pending',
        }]);
        // Legacy grounded rejection untouched.
        const stLegacy = await tx.events.getStatus(
          legacyRejectedChild.event_id!,
        );
        assertEquals(stLegacy?.grounding, 'grounded');
        assertEquals(stLegacy?.standing, 'rejected');
        assertEquals(await tx.waits.of(legacyRejectedChild.event_id!), []);
      });

      // New child citing m3 stays pending until m1 arrives!
      const newChild = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.message',
        sender: s.user,
        content: { body: 'post-upgrade child' },
        prev_events: [s.joinId],
        auth_events: version === '11'
          ? [s.g.createId, m3.event_id!]
          : [m3.event_id!],
        depth: 24,
        origin_server_ts: 240,
      });
      const pendingOut = await ingestRemote(
        room,
        [newChild],
        s.peer.name,
        s.deps,
      );
      assertEquals(pendingOut[0].outcome, 'pending');
      assertEquals(pendingOut[0].unresolved, 'auth');

      // Now m1 arrives via ordinary ingest -> resolves m2, m3 (as unpositioned
      // evidence preserving original receipt times) and grounds newChild once!
      const m1Out = await ingestRemote(room, [m1], s.peer.name, s.deps);
      assertEquals(m1Out[0].outcome, 'accepted');

      const headAfter = await room.tx(async (tx) => {
        for (const [ev, ts] of [[m2, 111111], [m3, 222222]] as const) {
          const st = await tx.events.getStatus(ev.event_id!);
          assertEquals(st?.standing, 'accepted');
          assertEquals(st?.grounding, 'evidence');
          assertEquals(st?.origin, 'v18-peer.test');
          assertEquals(st?.received_ts, ts);
          assertEquals(await tx.waits.of(ev.event_id!), []);
          assertEquals(await tx.segments.positionOf(ev.event_id!), null);
        }
        const stNew = await tx.events.getStatus(newChild.event_id!);
        assertEquals(stNew?.standing, 'accepted');
        assertEquals(stNew?.grounding, 'grounded');
        assert(await tx.segments.positionOf(newChild.event_id!));
        // Pre-upgrade grounded rejection still rejected!
        const stLegacy = await tx.events.getStatus(
          legacyRejectedChild.event_id!,
        );
        assertEquals(stLegacy?.standing, 'rejected');
        assertEquals(stLegacy?.grounding, 'grounded');
        return await tx.changes.head();
      });

      // Second open and drain is completely idempotent!
      await store.close();
      store = await openStore(cfg(dir), { schemas: v19Schemas });
      await recoverRoomWaits(store, 'test');
      room = await openRoom(store, s.g.roomId);
      assertEquals(await room.tx((tx) => tx.changes.head()), headAfter);
      await store.close();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test('4 v18->v19: ancestor already present before upgrade and pending->accepted history both seed accurate readiness', async () => {
  const dir = await Deno.makeTempDir();
  try {
    const s = await seedV18Room(dir, '11', '!mig-ready:test');
    const m1 = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'arrived before upgrade' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinRulesId, s.joinId],
      depth: 20,
      origin_server_ts: 200,
    });
    const m2 = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'm2 waiting on m1' },
      prev_events: [m1.event_id!],
      auth_events: [s.g.createId, s.joinRulesId, m1.event_id!],
      depth: 21,
      origin_server_ts: 210,
    });
    const m3 = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'm3 waiting on m2' },
      prev_events: [m2.event_id!],
      auth_events: [s.g.createId, s.joinRulesId, m2.event_id!],
      depth: 22,
      origin_server_ts: 220,
    });

    // Seed m2 (2.2) and m3 (2.3), then m1 arrives BEFORE upgrade!
    await seedLegacyRejectedEvidence(s.g.room, m2, {
      origin: 'p.test',
      receivedTs: 1000,
      rule: '2.2',
    });
    await seedLegacyRejectedEvidence(s.g.room, m3, {
      origin: 'p.test',
      receivedTs: 2000,
      rule: '2.3',
    });
    assertEquals(
      (await ingestRemote(s.g.room, [m1], s.peer.name, s.deps))[0].outcome,
      'accepted',
    );

    // Also test pending -> accepted parent P with dependent D rejected by 2.3!
    const parentP = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.message',
      sender: s.user,
      content: { body: 'parent of p' },
      prev_events: [s.joinId],
      auth_events: await authAt(
        s.g.room,
        { type: 'm.room.message', sender: s.user, content: {} },
        s.joinId,
      ),
      depth: 30,
      origin_server_ts: 300,
    });
    const pendingThenAccepted = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'was pending' },
      prev_events: [parentP.event_id!],
      auth_events: [s.g.createId, s.joinRulesId, s.joinId],
      depth: 31,
      origin_server_ts: 310,
    });
    const depOfPending = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'dep of pending' },
      prev_events: [pendingThenAccepted.event_id!],
      auth_events: [
        s.g.createId,
        s.joinRulesId,
        pendingThenAccepted.event_id!,
      ],
      depth: 32,
      origin_server_ts: 320,
    });
    // First pendingThenAccepted lands pending, then depOfPending is rejected
    // with 2.3, then parentP grounds pendingThenAccepted!
    assertEquals(
      (await ingestRemote(
        s.g.room,
        [pendingThenAccepted],
        s.peer.name,
        s.deps,
      ))[0].outcome,
      'pending',
    );
    await seedLegacyRejectedEvidence(s.g.room, depOfPending, {
      origin: 'p.test',
      receivedTs: 3000,
      rule: '2.3',
    });
    assertEquals(
      (await ingestRemote(s.g.room, [parentP], s.peer.name, s.deps))[0]
        .outcome,
      'accepted',
    );
    await s.store.close();

    // Upgrade to v19: m2 and depOfPending have READY waits; m3 has PENDING wait
    // on m2 (NOT ready because m2 is still undecided)!
    const store = await openStore(cfg(dir), { schemas: v19Schemas });
    const room = await openRoom(store, s.g.roomId);
    await room.tx(async (tx) => {
      const w2 = await tx.waits.of(m2.event_id!);
      assert(w2.length > 0 && w2.every((w) => w.state === 'ready'));
      const w3 = await tx.waits.of(m3.event_id!);
      assertEquals(w3.map((w) => [w.missing, w.state]), [[
        m2.event_id!,
        'pending',
      ]]);
      const wd = await tx.waits.of(depOfPending.event_id!);
      assert(wd.length > 0 && wd.every((w) => w.state === 'ready'));
    });

    // Startup drain resolves m2 -> m3 AND depOfPending cleanly with no timeline
    // positions!
    await recoverRoomWaits(store, 'test');
    await room.tx(async (tx) => {
      for (const ev of [m2, m3, depOfPending]) {
        const st = await tx.events.getStatus(ev.event_id!);
        assertEquals(st?.standing, 'accepted');
        assertEquals(st?.grounding, 'evidence');
        assertEquals(await tx.waits.of(ev.event_id!), []);
        assertEquals(await tx.segments.positionOf(ev.event_id!), null);
      }
    });
    await store.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('4 v18->v19: history-only outliers repaired; unverifiable, genuine negative, malformed, cycles and bad provenance all vetoed', async () => {
  const dir = await Deno.makeTempDir();
  try {
    const s = await seedV18Room(dir, '11', '!mig-vetoes:test');

    // 1. History-only incomplete outlier (repairable!).
    const histOutlier = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'history outlier' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinRulesId, '$missing-hist-auth'],
      depth: 20,
      origin_server_ts: 200,
    });
    await seedLegacyRejectedEvidence(s.g.room, histOutlier, {
      origin: 'hist.test',
      receivedTs: 5000,
      rule: '2.2',
      kind: 'history',
    });

    // 2. Unverifiable (even with reason:'auth') -> VETO!
    const unverif = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'unverifiable' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinRulesId, '$missing-u'],
      depth: 21,
      origin_server_ts: 201,
    });
    await seedLegacyRejectedEvidence(s.g.room, unverif, {
      origin: 'p.test',
      receivedTs: 5001,
      rule: 'unverifiable',
      reason: 'auth',
    });

    // 3. Missing + known out-of-selection (topic event is never in member
    //    selectionPairs!) -> VETO!
    const topicEv = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.topic',
      sender: s.user,
      state_key: '',
      content: { topic: 'not auth' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinId],
      depth: 22,
      origin_server_ts: 202,
    });
    await s.g.room.tx(async (tx) => {
      await tx.events.insert(topicEv.event_id!, topicEv);
      await tx.events.setStatus(topicEv.event_id!, {
        standing: 'accepted',
        grounding: 'evidence',
        origin: 'p.test',
        received_ts: 5002,
      });
      await tx.changes.append('event', topicEv.event_id!, {
        standing: 'accepted',
        reason: null,
        rule: null,
        type: topicEv.type,
        state_key: topicEv.state_key,
        sender: topicEv.sender,
        depth: topicEv.depth,
        origin_server_ts: topicEv.origin_server_ts,
        stay: null,
        offset: null,
        grounding: 'evidence',
        origin: 'p.test',
      });
    });
    const outOfSelection = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'out of selection' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, topicEv.event_id!, '$missing-oos'],
      depth: 23,
      origin_server_ts: 203,
    });
    await seedLegacyRejectedEvidence(s.g.room, outOfSelection, {
      origin: 'p.test',
      receivedTs: 5003,
      rule: '2.2',
    });

    // 4. Genuine negative (rule 4.3.7) -> VETO, plus dependent citing it with
    //    2.3 -> VETO!
    const genuineNeg = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: '@eve:remote.test',
      state_key: s.user,
      content: { membership: 'ban' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinId],
      depth: 24,
      origin_server_ts: 204,
    });
    await seedLegacyRejectedEvidence(s.g.room, genuineNeg, {
      origin: 'p.test',
      receivedTs: 5004,
      rule: '4.5.3',
    });
    const depOfGenuineNeg = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'cites genuine neg' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinRulesId, genuineNeg.event_id!],
      depth: 25,
      origin_server_ts: 205,
    });
    await seedLegacyRejectedEvidence(s.g.room, depOfGenuineNeg, {
      origin: 'p.test',
      receivedTs: 5005,
      rule: '2.3',
    });

    // 5. Unrecognized rule ('room_create' and null) -> VETO!
    const badRule = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'room_create rule' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinRulesId, '$missing-rc'],
      depth: 26,
      origin_server_ts: 206,
    });
    await seedLegacyRejectedEvidence(s.g.room, badRule, {
      origin: 'p.test',
      receivedTs: 5006,
      rule: 'room_create',
    });

    // 6. Missing provenance (no changes row!) -> VETO!
    const noProv = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'no provenance' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinRulesId, '$missing-np'],
      depth: 27,
      origin_server_ts: 207,
    });
    await s.g.room.tx(async (tx) => {
      await tx.events.insert(noProv.event_id!, noProv);
      await tx.events.setStatus(noProv.event_id!, {
        standing: 'rejected',
        grounding: 'evidence',
        origin: 'p.test',
        received_ts: 5007,
      });
    });

    // 7. Cycle (cycA <-> cycB) -> VETO!
    const cycA = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'cycA' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinRulesId, '$cycB'],
      depth: 28,
      origin_server_ts: 208,
    });
    const cycB: Pdu = {
      ...cycA,
      event_id: '$cycB',
      content: { membership: 'join', displayname: 'cycB' },
      auth_events: [s.g.createId, s.joinRulesId, cycA.event_id!],
      depth: 29,
      origin_server_ts: 209,
    };
    await seedLegacyRejectedEvidence(s.g.room, cycA, {
      origin: 'p.test',
      receivedTs: 5008,
      rule: '2.3',
    });
    await seedLegacyRejectedEvidence(s.g.room, cycB, {
      origin: 'p.test',
      receivedTs: 5009,
      rule: '2.3',
    });

    // 8. Duplicate raw auth_events ID -> VETO!
    const dupAuth = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'dup auth' },
      prev_events: [s.joinId],
      auth_events: [
        s.g.createId,
        s.joinRulesId,
        '$missing-dup',
        '$missing-dup',
      ],
      depth: 30,
      origin_server_ts: 210,
    });
    await seedLegacyRejectedEvidence(s.g.room, dupAuth, {
      origin: 'p.test',
      receivedTs: 5010,
      rule: '2.2',
    });

    await s.store.close();

    // Upgrade to v19!
    const store = await openStore(cfg(dir), { schemas: v19Schemas });
    const room = await openRoom(store, s.g.roomId);
    await room.tx(async (tx) => {
      // ONLY histOutlier gets a wait!
      assertEquals(await tx.waits.of(histOutlier.event_id!), [{
        missing: '$missing-hist-auth',
        waiting: histOutlier.event_id!,
        kind: 'evidence-auth',
        since: 5000,
        expires: null,
        state: 'pending',
      }]);
      // Every veto case has ZERO waits!
      for (
        const vetoed of [
          unverif,
          outOfSelection,
          genuineNeg,
          depOfGenuineNeg,
          badRule,
          noProv,
          cycA,
          cycB,
          dupAuth,
        ]
      ) {
        assertEquals(
          await tx.waits.of(vetoed.event_id!),
          [],
          `expected zero waits for ${vetoed.event_id}`,
        );
      }
    });
    await store.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('review migration: malformed retained rows never prove absence or fail open; remaining section 6 vetoes (multi-decision, distinct-id pair, wrong create, v12 room binding, pending+genuine)', async () => {
  for (const version of ['11', '12'] as const) {
    const dir = await Deno.makeTempDir();
    try {
      const s = await seedV18Room(
        dir,
        version,
        version === '11' ? '!mig-review-v11:test' : undefined,
      );
      const baseAuth = version === '11'
        ? [s.g.createId, s.joinRulesId]
        : [s.joinRulesId];
      const ruleSel = version === '11' ? '2.2' : '3.2';
      const ruleRej = version === '11' ? '2.3' : '3.3';
      const vetoedIds: string[] = [];

      // 1. Retained malformed rows (non-object JSON 'null' and incomplete '{}')
      //    must NEVER be treated as a proven DB miss and must NEVER crash open!
      const badObjId = '$malformed-obj-row';
      const nullJsonId = '$null-json-row';
      const conn18 = await s.store.room(s.g.roomId);
      await conn18.execute(
        `INSERT INTO events(id, pdu, type, state_key, sender, depth, origin_ts)
         VALUES(?, '{}', 'm.room.member', ?, ?, 15, 150)`,
        [badObjId, s.user, s.user],
      );
      await conn18.execute(
        `INSERT INTO events(id, pdu, type, state_key, sender, depth, origin_ts)
         VALUES(?, 'null', 'm.room.member', ?, ?, 16, 160)`,
        [nullJsonId, s.user, s.user],
      );
      const citesBadObj = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'cites bad obj' },
        prev_events: [s.joinId],
        auth_events: [...baseAuth, badObjId],
        depth: 20,
        origin_server_ts: 200,
      });
      const citesNullJson = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'cites null json' },
        prev_events: [s.joinId],
        auth_events: [...baseAuth, nullJsonId],
        depth: 21,
        origin_server_ts: 201,
      });
      await seedLegacyRejectedEvidence(s.g.room, citesBadObj, {
        origin: 'p.test',
        receivedTs: 6001,
        rule: ruleSel,
      });
      await seedLegacyRejectedEvidence(s.g.room, citesNullJson, {
        origin: 'p.test',
        receivedTs: 6002,
        rule: ruleSel,
      });
      vetoedIds.push(citesBadObj.event_id!, citesNullJson.event_id!);

      // 2. Multiple decisions for one ID:
      //    (a) incomplete 2.2/3.2 superseded by unverifiable -> VETO
      const supersededUnverif = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'superseded unverif' },
        prev_events: [s.joinId],
        auth_events: [...baseAuth, '$missing-multi-1'],
        depth: 22,
        origin_server_ts: 202,
      });
      await seedLegacyRejectedEvidence(s.g.room, supersededUnverif, {
        origin: 'p.test',
        receivedTs: 6003,
        rule: ruleSel,
      });
      await s.g.room.tx(async (tx) => {
        await tx.changes.append('transition', supersededUnverif.event_id!, {
          from: { standing: 'rejected', grounding: 'evidence' },
          standing: 'rejected',
          reason: null,
          rule: 'unverifiable',
          type: supersededUnverif.type,
          state_key: supersededUnverif.state_key,
          sender: supersededUnverif.sender,
          depth: supersededUnverif.depth,
          origin_server_ts: supersededUnverif.origin_server_ts,
          stay: null,
          offset: null,
          grounding: 'evidence',
          origin: 'p.test',
        });
      });
      vetoedIds.push(supersededUnverif.event_id!);

      //    (b) prior genuine negative followed by 2.2/3.2 -> VETO
      const priorGenuine = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'prior genuine' },
        prev_events: [s.joinId],
        auth_events: [...baseAuth, '$missing-multi-2'],
        depth: 23,
        origin_server_ts: 203,
      });
      await seedLegacyRejectedEvidence(s.g.room, priorGenuine, {
        origin: 'p.test',
        receivedTs: 6004,
        rule: version === '11' ? '4.5.3' : '5.5.3',
      });
      await s.g.room.tx(async (tx) => {
        await tx.changes.append('transition', priorGenuine.event_id!, {
          from: { standing: 'rejected', grounding: 'evidence' },
          standing: 'rejected',
          reason: 'auth',
          rule: ruleSel,
          type: priorGenuine.type,
          state_key: priorGenuine.state_key,
          sender: priorGenuine.sender,
          depth: priorGenuine.depth,
          origin_server_ts: priorGenuine.origin_server_ts,
          stay: null,
          offset: null,
          grounding: 'evidence',
          origin: 'p.test',
        });
      });
      vetoedIds.push(priorGenuine.event_id!);

      // 3. Distinct IDs for the same (type, state_key) pair -> VETO
      const altMember = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'alt member' },
        prev_events: [s.joinId],
        auth_events: [...baseAuth, s.joinId],
        depth: 24,
        origin_server_ts: 204,
      });
      assertEquals(
        (await ingestRemote(s.g.room, [altMember], s.peer.name, s.deps))[0]
          .outcome,
        'accepted',
      );
      const dupPairDistinctIds = await remoteEvent(
        s.g.roomId,
        s.peer,
        version,
        {
          type: 'm.room.member',
          sender: s.user,
          state_key: s.user,
          content: { membership: 'join', displayname: 'dup pair' },
          prev_events: [s.joinId],
          auth_events: [...baseAuth, s.joinId, altMember.event_id!],
          depth: 25,
          origin_server_ts: 205,
        },
      );
      await seedLegacyRejectedEvidence(s.g.room, dupPairDistinctIds, {
        origin: 'p.test',
        receivedTs: 6005,
        rule: ruleSel,
      });
      vetoedIds.push(dupPairDistinctIds.event_id!);

      // 4. Wrong create -> VETO (v11 cites other create; v12 puts create in auth)
      const wrongCreate = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'wrong create' },
        prev_events: [s.joinId],
        auth_events: version === '11'
          ? ['$other-room-create', s.joinRulesId, '$missing-wc']
          : [s.g.createId, s.joinRulesId, '$missing-wc'],
        depth: 26,
        origin_server_ts: 206,
      });
      await seedLegacyRejectedEvidence(s.g.room, wrongCreate, {
        origin: 'p.test',
        receivedTs: 6006,
        rule: ruleSel,
      });
      vetoedIds.push(wrongCreate.event_id!);

      // 5. Pending + definite rejection on two direct deps of one 2.3/3.3
      //    candidate -> VETO
      const pendingDep = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'pending dep' },
        prev_events: ['$never-arrives-prev'],
        auth_events: [...baseAuth, s.joinId],
        depth: 27,
        origin_server_ts: 207,
      });
      assertEquals(
        (await ingestRemote(s.g.room, [pendingDep], s.peer.name, s.deps))[0]
          .outcome,
        'pending',
      );
      const genuineDefDep = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.power_levels',
        sender: '@eve:remote.test',
        state_key: '',
        content: { users: {} },
        prev_events: [s.joinId],
        auth_events: version === '11' ? [s.g.createId] : [],
        depth: 28,
        origin_server_ts: 208,
      });
      await seedLegacyRejectedEvidence(s.g.room, genuineDefDep, {
        origin: 'p.test',
        receivedTs: 6007,
        rule: version === '11' ? '5' : '6',
      });
      const pendingPlusDefinite = await remoteEvent(
        s.g.roomId,
        s.peer,
        version,
        {
          type: 'm.room.member',
          sender: s.user,
          state_key: s.user,
          content: { membership: 'join', displayname: 'pending+definite' },
          prev_events: [s.joinId],
          auth_events: [
            ...(version === '11' ? [s.g.createId] : []),
            genuineDefDep.event_id!,
            pendingDep.event_id!,
          ],
          depth: 29,
          origin_server_ts: 209,
        },
      );
      await seedLegacyRejectedEvidence(s.g.room, pendingPlusDefinite, {
        origin: 'p.test',
        receivedTs: 6008,
        rule: ruleRej,
      });
      vetoedIds.push(pendingPlusDefinite.event_id!);

      // 6. v12 room binding vetoes: rule '2' (room_id.not_create), wrong room_id
      //    binding, and v11 rule '2.2' in a v12 room -> ALL VETO!
      if (version === '12') {
        const v12Rule2 = await remoteEvent(s.g.roomId, s.peer, '12', {
          type: 'm.room.member',
          sender: s.user,
          state_key: s.user,
          content: { membership: 'join', displayname: 'v12 rule 2' },
          prev_events: [s.joinId],
          auth_events: [s.joinRulesId, '$missing-v12-r2'],
          depth: 30,
          origin_server_ts: 210,
        });
        await seedLegacyRejectedEvidence(s.g.room, v12Rule2, {
          origin: 'p.test',
          receivedTs: 6009,
          rule: '2',
        });
        vetoedIds.push(v12Rule2.event_id!);

        const v12WrongRoom = await remoteEvent(
          '!wrong-v12-room',
          s.peer,
          '12',
          {
            type: 'm.room.member',
            sender: s.user,
            state_key: s.user,
            content: { membership: 'join', displayname: 'v12 wrong room' },
            prev_events: [s.joinId],
            auth_events: [s.joinRulesId, '$missing-v12-wr'],
            depth: 31,
            origin_server_ts: 211,
          },
        );
        await seedLegacyRejectedEvidence(s.g.room, v12WrongRoom, {
          origin: 'p.test',
          receivedTs: 6010,
          rule: '3.2',
        });
        vetoedIds.push(v12WrongRoom.event_id!);

        const v12WrongRuleTable = await remoteEvent(s.g.roomId, s.peer, '12', {
          type: 'm.room.member',
          sender: s.user,
          state_key: s.user,
          content: { membership: 'join', displayname: 'v12 with 2.2' },
          prev_events: [s.joinId],
          auth_events: [s.joinRulesId, '$missing-v12-22'],
          depth: 32,
          origin_server_ts: 212,
        });
        await seedLegacyRejectedEvidence(s.g.room, v12WrongRuleTable, {
          origin: 'p.test',
          receivedTs: 6011,
          rule: '2.2',
        });
        vetoedIds.push(v12WrongRuleTable.event_id!);
      }

      // Control: one genuinely repairable event in the same room still repairs!
      const goodControl = await remoteEvent(s.g.roomId, s.peer, version, {
        type: 'm.room.member',
        sender: s.user,
        state_key: s.user,
        content: { membership: 'join', displayname: 'valid control' },
        prev_events: [s.joinId],
        auth_events: [...baseAuth, '$genuinely-absent-control'],
        depth: 33,
        origin_server_ts: 213,
      });
      await seedLegacyRejectedEvidence(s.g.room, goodControl, {
        origin: 'p.test',
        receivedTs: 6012,
        rule: ruleSel,
      });

      await s.store.close();

      // Upgrade to v19: MUST NOT throw, must repair ONLY goodControl, and
      // seed ZERO waits for every vetoed case!
      const store = await openStore(cfg(dir), { schemas: v19Schemas });
      const room = await openRoom(store, s.g.roomId);
      await room.tx(async (tx) => {
        assertEquals(await tx.waits.of(goodControl.event_id!), [{
          missing: '$genuinely-absent-control',
          waiting: goodControl.event_id!,
          kind: 'evidence-auth',
          since: 6012,
          expires: null,
          state: 'pending',
        }]);
        for (const id of vetoedIds) {
          assertEquals(
            await tx.waits.of(id),
            [],
            `expected zero waits for vetoed ${id} (v${version})`,
          );
        }
      });
      await store.close();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test('review migration: walk bound and undecodable JSON row never prove absence or seed speculative waits', async () => {
  const dir = await Deno.makeTempDir();
  try {
    const s = await seedV18Room(dir, '11', '!mig-walk-bound:test');
    const cand = await remoteEvent(s.g.roomId, s.peer, '11', {
      type: 'm.room.member',
      sender: s.user,
      state_key: s.user,
      content: { membership: 'join', displayname: 'beyond walk bound' },
      prev_events: [s.joinId],
      auth_events: [s.g.createId, s.joinRulesId, '$unread-missing'],
      depth: 20,
      origin_server_ts: 200,
    });
    await seedLegacyRejectedEvidence(s.g.room, cand, {
      origin: 'p.test',
      receivedTs: 7001,
      rule: '2.2',
    });

    const db = await s.store.room(s.g.roomId);
    // 1. Walk limit of 2 reads only [cand, createId]; joinRulesId and
    //    $unread-missing are never queried -> NOT proven absent -> 0 waits!
    await db.tx((conn) => migrateEvidenceWaits(conn, { walkLimit: 2 }));
    assertEquals(await s.g.room.tx((tx) => tx.waits.of(cand.event_id!)), []);

    // 2. Unparseable JSON row returned for '$unread-missing' -> retained
    //    malformed row, NOT a DB miss -> 0 waits and no crash!
    await db.tx(async (conn) => {
      const wrapped = new Proxy(conn, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return async (
              sql: string,
              params?: Parameters<Conn['query']>[1],
            ) => {
              const rows = await target.query(sql, params);
              if (
                sql.includes('FROM events WHERE id IN') &&
                Array.isArray(params) && params.includes('$unread-missing')
              ) {
                return [
                  ...rows,
                  {
                    id: '$unread-missing',
                    pdu: '{broken-json',
                    type: 'm.room.member',
                    state_key: s.user,
                    sender: s.user,
                    depth: 19,
                    origin_ts: 190,
                  },
                ];
              }
              return rows;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await migrateEvidenceWaits(wrapped);
    });
    assertEquals(await s.g.room.tx((tx) => tx.waits.of(cand.event_id!)), []);

    // 3. Positive control on the real conn (full walk, genuine DB miss) ->
    //    seeds exact wait on '$unread-missing'!
    await db.tx((conn) => migrateEvidenceWaits(conn));
    assertEquals(await s.g.room.tx((tx) => tx.waits.of(cand.event_id!)), [{
      missing: '$unread-missing',
      waiting: cand.event_id!,
      kind: 'evidence-auth',
      since: 7001,
      expires: null,
      state: 'pending',
    }]);
    await s.store.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
