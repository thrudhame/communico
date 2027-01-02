// tests/room-auth-readiness.test.ts — item 2a: shared dependency readiness,
// evidence write/resolution transition owner, live ingest auth waits,
// pre-upgrade wait carry-over, same-drain/startup recovery, failure-then-retry,
// and typed unresolved batch outcomes.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { canonicalJson } from '#engine/canonical.ts';
import type { Pdu } from '#engine/pdu.ts';
import {
  authInputState,
  classifyDeclaredAuth,
  isGroundedParent,
  roomCreateId,
  roomVersionOf,
} from '#engine/room/build.ts';
import type { RemoteDeps } from '#engine/room/deps.ts';
import {
  resolveEvidenceInTx,
  writeEvidenceInTx,
} from '#engine/room/evidence.ts';
import { backfill } from '#engine/room/history.ts';
import { openRoom, roomSchema } from '#engine/room/index.ts';
import {
  afterLocalCommit,
  ingestInTx,
  resumeWaits,
} from '#engine/room/ingest.ts';
import { ingestRemote, replayRemoteBatch } from '#engine/room/remote.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import { registerRoom } from '#engine/server/registry.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { recoverRoomWaits } from '#engine/server/startup.ts';
import { Conn } from '#engine/store/db.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/index.ts';
import { genesis } from './fixtures/genesis.ts';
import { authAt } from './fixtures/auth.ts';
import {
  fakeFetcher,
  fakeKeyResolver,
  makeRemoteServer,
  remoteEvent,
} from './fixtures/remote.ts';

const config = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});

const fullSchemas = {
  room: roomSchema,
  server: serverSchema,
  tenant: tenantSchema,
};

async function withStore(
  fn: (store: Store, dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const store = await openStore(config(dir), { schemas: fullSchemas });
  try {
    await fn(store, dir);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}

async function currentKeyOrNull(
  room: Awaited<ReturnType<typeof openRoom>>,
  type: string,
  stateKey: string,
): Promise<string | null> {
  return await room.tx(async (tx) => {
    const stay = (await tx.segments.openStay())!;
    const group = (await tx.state.current(stay.id))!;
    return await tx.state.groupKey(group, type, stateKey);
  });
}

async function currentKey(
  room: Awaited<ReturnType<typeof openRoom>>,
  type: string,
  stateKey: string,
): Promise<string> {
  const value = await currentKeyOrNull(room, type, stateKey);
  assert(value !== null, `missing state key ${type}/${stateKey}`);
  return value;
}

Deno.test('2a: grounded prev with missing declared auth stays pending and grounds on arrival (v11 & v12)', async () => {
  for (const version of ['11', '12'] as const) {
    await withStore(async (store) => {
      const g = await genesis(store, {
        version,
        roomId: version === '11' ? '!auth-wait-v11:test' : undefined,
        joinRule: 'public',
      });
      const server = await makeRemoteServer('remote.test');
      const user = '@rudy:remote.test';
      const { fetcher } = fakeFetcher({});
      const deps: RemoteDeps = {
        keys: fakeKeyResolver(server),
        fetcher,
        self: g.signer.serverName,
        limits: { waitMs: 0, limit: 10, budgetMs: 8000 },
        ungroundedMs: 3_600_000,
      };
      // First join rudy so the live room state authorizes rudy, then construct
      // a second membership event (profile update) that arrives later and is
      // cited in msg.auth_events while msg.prev_events is already grounded.
      const join1 = await remoteEvent(g.roomId, server, version, {
        type: 'm.room.member',
        sender: user,
        state_key: user,
        content: { membership: 'join', displayname: 'Rudy 1' },
        prev_events: [g.tipId],
        auth_events: await authAt(g.room, {
          type: 'm.room.member',
          sender: user,
          state_key: user,
          content: { membership: 'join' },
        }, g.tipId),
        origin_server_ts: 100,
      });
      assertEquals(
        (await ingestRemote(g.room, [join1], server.name, deps))[0].outcome,
        'accepted',
      );
      const plId = await currentKeyOrNull(g.room, 'm.room.power_levels', '');
      const jrId = await currentKey(g.room, 'm.room.join_rules', '');
      const join2Auth = [
        ...(version === '11' ? [g.createId] : []),
        ...(plId === null ? [] : [plId]),
        jrId,
        String(join1.event_id),
      ];
      const join2 = await remoteEvent(g.roomId, server, version, {
        type: 'm.room.member',
        sender: user,
        state_key: user,
        content: { membership: 'join', displayname: 'Rudy 2' },
        prev_events: [String(join1.event_id)],
        auth_events: join2Auth,
        origin_server_ts: 150,
      });
      const msgAuth = [
        ...(version === '11' ? [g.createId] : []),
        ...(plId === null ? [] : [plId]),
        String(join2.event_id),
      ];
      const msg = await remoteEvent(g.roomId, server, version, {
        type: 'm.room.message',
        sender: user,
        content: { msgtype: 'm.text', body: 'waits for join2 auth' },
        prev_events: [String(join1.event_id)],
        auth_events: msgAuth,
        origin_server_ts: 200,
      });

      const first = await ingestRemote(
        g.room,
        [msg],
        server.name,
        deps,
        'pushed',
        `auth-wait-batch-${version}`,
      );
      assertEquals(first[0].outcome, 'pending');
      assertEquals(first[0].unresolved, 'auth');
      assertEquals(
        await replayRemoteBatch(
          g.room,
          [msg],
          server.name,
          deps.self,
          `auth-wait-batch-${version}`,
        ),
        first,
      );
      await g.room.tx(async (tx) => {
        const status = await tx.events.getStatus(String(msg.event_id));
        assertEquals(status?.grounding, 'pending');
        const waits = await tx.waits.of(String(msg.event_id));
        assertEquals(waits.length, 1);
        assertEquals(waits[0].missing, String(join2.event_id));
        assertEquals(waits[0].kind, 'auth');
        assert(waits[0].expires !== null);
        assertEquals(await tx.segments.positionOf(String(msg.event_id)), null);
      });

      // Ordinary arrival of join2 wakes and grounds msg as accepted once.
      const arrived = await ingestRemote(g.room, [join2], server.name, deps);
      assertEquals(arrived[0].outcome, 'accepted');
      await g.room.tx(async (tx) => {
        const status = await tx.events.getStatus(String(msg.event_id));
        assertEquals(status?.grounding, 'grounded');
        assertEquals(status?.standing, 'accepted');
        assertEquals(await tx.waits.of(String(msg.event_id)), []);
        assert(await tx.segments.positionOf(String(msg.event_id)) !== null);
        const transitions = (await tx.changes.after(0, 200)).filter((c) =>
          c.kind === 'transition' && c.event === String(msg.event_id)
        );
        assertEquals(transitions.length, 1);
      });
    });
  }
});

Deno.test('2a: distinct readiness facts, SQL parity, evidence-only arrival, rejection and non-permission', async () => {
  await withStore(async (store) => {
    const g = await genesis(store, {
      roomId: '!auth-facts:test',
      joinRule: 'public',
    });
    const server = await makeRemoteServer('remote.test');
    const user = '@rudy:remote.test';
    const plId = await currentKey(g.room, 'm.room.power_levels', '');
    const jrId = await currentKey(g.room, 'm.room.join_rules', '');
    const { fetcher } = fakeFetcher({});
    const deps: RemoteDeps = {
      keys: fakeKeyResolver(server),
      fetcher,
      self: g.signer.serverName,
      limits: { waitMs: 0, limit: 10, budgetMs: 8000 },
      ungroundedMs: 3_600_000,
    };

    const join1 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join' },
      prev_events: [g.tipId],
      auth_events: [g.createId, plId, jrId],
      origin_server_ts: 100,
    });
    assertEquals(
      (await ingestRemote(g.room, [join1], server.name, deps))[0].outcome,
      'accepted',
    );

    // 1. Evidence-only accepted join wakes auth wait (not prev wait).
    const joinEv = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join', displayname: 'evidence-only' },
      prev_events: ['$absent-prev'],
      auth_events: [g.createId, plId, jrId, String(join1.event_id)],
      origin_server_ts: 120,
    });
    // 2. Evidence-only leave is decided accepted evidence, yet does NOT imply
    // permission for a message citing it in auth_events.
    const leaveEv = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'leave' },
      prev_events: ['$absent-prev-2'],
      auth_events: [g.createId, plId, String(join1.event_id)],
      origin_server_ts: 125,
    });
    // 3. Evidence-only rejected member (unauthorized ban by non-moderator) is
    // decided rejected evidence -> wakes auth wait and rejects fail-closed.
    const badBanEv = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: '@other:remote.test',
      content: { membership: 'ban' },
      prev_events: ['$absent-prev-3'],
      auth_events: [g.createId, plId, String(join1.event_id)],
      origin_server_ts: 128,
    });

    const msgOnEv = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'auth by evidence' },
      prev_events: [String(join1.event_id)],
      auth_events: [g.createId, plId, String(joinEv.event_id)],
      origin_server_ts: 130,
    });
    const msgPrevOnEv = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'prev on evidence cannot ground' },
      prev_events: [String(joinEv.event_id)],
      auth_events: [g.createId, plId, String(join1.event_id)],
      origin_server_ts: 131,
    });
    const msgOnLeaveEv = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'leave evidence denies permission' },
      prev_events: [String(join1.event_id)],
      auth_events: [g.createId, plId, String(leaveEv.event_id)],
      origin_server_ts: 132,
    });
    const msgOnRejectedEv = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: '@other:remote.test',
      content: { membership: 'invite' },
      prev_events: [String(join1.event_id)],
      auth_events: [
        g.createId,
        plId,
        jrId,
        String(join1.event_id),
        String(badBanEv.event_id),
      ],
      origin_server_ts: 133,
    });

    for (const pdu of [msgOnEv, msgPrevOnEv, msgOnLeaveEv, msgOnRejectedEv]) {
      const out = await ingestRemote(g.room, [pdu], server.name, deps);
      assertEquals(out[0].outcome, 'pending');
    }

    // Write all three evidence events through the shared owner.
    await g.room.tx(async (tx) => {
      const rulebook = getRulebook('11');
      const r1 = await writeEvidenceInTx(tx, {
        eventId: String(joinEv.event_id),
        pdu: joinEv,
        origin: server.name,
        rulebook,
        createId: g.createId,
      });
      assertEquals(r1.standing, 'accepted');
      assertEquals(r1.unresolved, false);
      const r2 = await writeEvidenceInTx(tx, {
        eventId: String(leaveEv.event_id),
        pdu: leaveEv,
        origin: server.name,
        rulebook,
        createId: g.createId,
      });
      assertEquals(r2.standing, 'accepted');
      assertEquals(r2.unresolved, false);
      const r3 = await writeEvidenceInTx(tx, {
        eventId: String(badBanEv.event_id),
        pdu: badBanEv,
        origin: server.name,
        rulebook,
        createId: g.createId,
      });
      assertEquals(r3.standing, 'rejected');
      assertEquals(r3.unresolved, false);

      // Verify shared reader facts directly.
      assertEquals(await isGroundedParent(tx, String(join1.event_id)), true);
      assertEquals(await isGroundedParent(tx, String(joinEv.event_id)), false);
      assertEquals(await authInputState(tx, String(join1.event_id)), {
        ready: true,
        role: 'grounded',
        standing: 'accepted',
      });
      assertEquals(await authInputState(tx, String(joinEv.event_id)), {
        ready: true,
        role: 'evidence',
        standing: 'accepted',
      });
      assertEquals(await authInputState(tx, String(badBanEv.event_id)), {
        ready: true,
        role: 'evidence',
        standing: 'rejected',
      });
      // SQL wakeup parity: prev wait on evidence stays pending, auth waits wake.
      const prevWait = await tx.waits.of(String(msgPrevOnEv.event_id));
      assertEquals(prevWait.length, 1);
      assertEquals(prevWait[0].state, 'pending');
    });

    await resumeWaits(g.room, { self: g.signer.serverName }, [
      String(joinEv.event_id),
      String(leaveEv.event_id),
      String(badBanEv.event_id),
    ]);

    await g.room.tx(async (tx) => {
      // msgOnEv: accepted and positioned.
      const s1 = await tx.events.getStatus(String(msgOnEv.event_id));
      assertEquals(s1?.grounding, 'grounded');
      assertEquals(s1?.standing, 'accepted');
      assert(await tx.segments.positionOf(String(msgOnEv.event_id)) !== null);
      // msgPrevOnEv: still pending because joinEv is only evidence, not grounded.
      const s2 = await tx.events.getStatus(String(msgPrevOnEv.event_id));
      assertEquals(s2?.grounding, 'pending');
      // msgOnLeaveEv: decided accepted evidence does NOT imply permission -> rejected!
      const s3 = await tx.events.getStatus(String(msgOnLeaveEv.event_id));
      assertEquals(s3?.grounding, 'grounded');
      assertEquals(s3?.standing, 'rejected');
      assertEquals(
        await tx.segments.positionOf(String(msgOnLeaveEv.event_id)),
        null,
      );
      // msgOnRejectedEv: decided rejected evidence -> rejected fail-closed!
      const s4 = await tx.events.getStatus(String(msgOnRejectedEv.event_id));
      assertEquals(s4?.grounding, 'grounded');
      assertEquals(s4?.standing, 'rejected');
      assertEquals(await tx.waits.of(String(msgOnRejectedEv.event_id)), []);
      // Outliers themselves remain evidence with no timeline positions.
      for (const ev of [joinEv, leaveEv, badBanEv]) {
        assertEquals(
          (await tx.events.getStatus(String(ev.event_id)))?.grounding,
          'evidence',
        );
        assertEquals(await tx.segments.positionOf(String(ev.event_id)), null);
      }
    });
  });
});

for (
  const mode of [
    'same-drain',
    'startup',
    'failure-arrival',
    'failure-startup',
  ] as const
) {
  Deno.test(`2a: chained undecided evidence -> live resolves via ${mode} without timeline positions for outliers`, async () => {
    const dir = await Deno.makeTempDir();
    let store = await openStore(config(dir), { schemas: fullSchemas });
    try {
      const g = await genesis(store, {
        roomId: `!ev-chain-${mode}:test`,
        joinRule: 'public',
      });
      await registerRoom(store, g.room.id);
      const server = await makeRemoteServer('remote.test');
      const user = '@rudy:remote.test';
      const plId = await currentKey(g.room, 'm.room.power_levels', '');
      const jrId = await currentKey(g.room, 'm.room.join_rules', '');
      const { fetcher } = fakeFetcher({});
      const deps: RemoteDeps = {
        keys: fakeKeyResolver(server),
        fetcher,
        self: g.signer.serverName,
        limits: { waitMs: 0, limit: 10, budgetMs: 8000 },
        ungroundedMs: 3_600_000,
      };
      // Ground an initial join so live room state allows rudy's later message.
      const baseJoin = await remoteEvent(g.roomId, server, '11', {
        type: 'm.room.member',
        sender: user,
        state_key: user,
        content: { membership: 'join', displayname: 'base' },
        prev_events: [g.tipId],
        auth_events: [g.createId, plId, jrId],
        origin_server_ts: 90,
      });
      assertEquals(
        (await ingestRemote(g.room, [baseJoin], server.name, deps))[0].outcome,
        'accepted',
      );

      // Chain: ancestor (missing) -> outlier1 (evidence) -> outlier2 (evidence) -> liveMsg (pending).
      const ancestor = await remoteEvent(g.roomId, server, '11', {
        type: 'm.room.member',
        sender: user,
        state_key: user,
        content: { membership: 'join', displayname: 'ancestor' },
        prev_events: [String(baseJoin.event_id)],
        auth_events: [g.createId, plId, jrId, String(baseJoin.event_id)],
        origin_server_ts: 100,
      });
      const outlier1 = await remoteEvent(g.roomId, server, '11', {
        type: 'm.room.member',
        sender: user,
        state_key: user,
        content: { membership: 'join', displayname: 'outlier1' },
        prev_events: ['$absent-o1'],
        auth_events: [g.createId, plId, jrId, String(ancestor.event_id)],
        origin_server_ts: 110,
      });
      const outlier2 = await remoteEvent(g.roomId, server, '11', {
        type: 'm.room.member',
        sender: user,
        state_key: user,
        content: { membership: 'join', displayname: 'outlier2' },
        prev_events: ['$absent-o2'],
        auth_events: [g.createId, plId, jrId, String(outlier1.event_id)],
        origin_server_ts: 120,
      });
      const liveMsg = await remoteEvent(g.roomId, server, '11', {
        type: 'm.room.message',
        sender: user,
        content: { msgtype: 'm.text', body: 'depends on outlier2' },
        prev_events: [String(baseJoin.event_id)],
        auth_events: [g.createId, plId, String(outlier2.event_id)],
        origin_server_ts: 130,
      });
      const corruptEv = await remoteEvent(g.roomId, server, '11', {
        type: 'm.room.topic',
        sender: user,
        state_key: '',
        content: { topic: 'corrupt' },
        prev_events: ['$absent-corrupt'],
        auth_events: [g.createId, plId, String(baseJoin.event_id)],
        origin_server_ts: 135,
      });

      const o1Ts = 55_001;
      const o2Ts = 55_002;
      await g.room.tx(async (tx) => {
        const rulebook = getRulebook('11');
        const w1 = await writeEvidenceInTx(tx, {
          eventId: String(outlier1.event_id),
          pdu: outlier1,
          origin: 'first.outlier.test',
          rulebook,
          createId: g.createId,
          receivedTs: o1Ts,
        });
        assertEquals(w1.unresolved, true);
        assertEquals(w1.standing, 'rejected');

        const w2 = await writeEvidenceInTx(tx, {
          eventId: String(outlier2.event_id),
          pdu: outlier2,
          origin: 'second.outlier.test',
          rulebook,
          createId: g.createId,
          receivedTs: o2Ts,
        });
        assertEquals(w2.unresolved, true);
        // outlier1 has an evidence-auth wait -> outlier2's wait MUST stay pending.
        assertEquals(
          (await tx.waits.of(String(outlier2.event_id)))[0].state,
          'pending',
        );

        const wc = await writeEvidenceInTx(tx, {
          eventId: String(corruptEv.event_id),
          pdu: corruptEv,
          origin: server.name,
          rulebook,
          createId: g.createId,
          corrupted: true,
        });
        assertEquals(wc.unresolved, false);
        assertEquals(wc.rule, 'unverifiable');
      });

      const pendingOut = await ingestRemote(
        g.room,
        [liveMsg],
        server.name,
        deps,
      );
      assertEquals(pendingOut[0].outcome, 'pending');
      assertEquals(pendingOut[0].unresolved, 'auth');

      // Commit ancestor directly in a room tx (without running resumeWaits yet)
      // to test ready-evidence-auth still counting as unresolved!
      await g.room.tx(async (tx) => {
        await ingestInTx(tx, g.room.id, ancestor, {
          remote: {
            origin: server.name,
            self: g.signer.serverName,
            oversized: false,
            ungroundedMs: 3_600_000,
          },
        });
        // Now outlier1's evidence-auth wait is 'ready', yet outlier1 is STILL
        // unresolved until resolved! Neither outlier2 nor liveMsg may be ready.
        const w1 = await tx.waits.of(String(outlier1.event_id));
        assertEquals(w1.length, 1);
        assertEquals(w1[0].state, 'ready');
        assertEquals(await authInputState(tx, String(outlier1.event_id)), {
          ready: false,
          reason: 'unresolved_evidence',
        });
        assertEquals(
          (await tx.waits.of(String(outlier2.event_id)))[0].state,
          'pending',
        );
        assertEquals(
          (await tx.waits.of(String(liveMsg.event_id)))[0].state,
          'pending',
        );
      });

      if (mode === 'same-drain') {
        await afterLocalCommit(
          g.room,
          String(ancestor.event_id),
          g.signer.serverName,
        );
      } else if (mode === 'startup') {
        await store.close();
        store = await openStore(config(dir), { schemas: fullSchemas });
        await recoverRoomWaits(store, g.signer.serverName);
        g.room = await openRoom(store, g.room.id);
      } else {
        // Inject a failure right before outlier2's locked resolution!
        const origTx = g.room.tx;
        let failNext = false;
        let injected = false;
        g.room.tx = async (fn) => {
          if (failNext) {
            failNext = false;
            throw new Error('injected evidence failure');
          }
          const result = await origTx(fn);
          if (
            !injected && result && typeof result === 'object' &&
            'kind' in result && result.kind === 'evidence-auth' &&
            'eventId' in result && result.eventId === String(outlier2.event_id)
          ) {
            injected = true;
            failNext = true;
          }
          return result;
        };
        try {
          await assertRejects(
            () =>
              afterLocalCommit(
                g.room,
                String(ancestor.event_id),
                g.signer.serverName,
              ),
            Error,
            'injected evidence failure',
          );
        } finally {
          g.room.tx = origTx;
        }
        // outlier1 already resolved; outlier2's wait remains ready for retry.
        await g.room.tx(async (tx) => {
          assertEquals(
            (await tx.events.getStatus(String(outlier1.event_id)))?.standing,
            'accepted',
          );
          assertEquals(
            (await tx.waits.of(String(outlier2.event_id)))[0].state,
            'ready',
          );
        });
        if (mode === 'failure-startup') {
          await store.close();
          store = await openStore(config(dir), { schemas: fullSchemas });
          await recoverRoomWaits(store, g.signer.serverName);
          g.room = await openRoom(store, g.room.id);
        } else {
          await resumeWaits(g.room, { self: g.signer.serverName }, [
            String(ancestor.event_id),
          ]);
        }
      }

      // Verify final state across all four modes!
      await g.room.tx(async (tx) => {
        const s1 = await tx.events.getStatus(String(outlier1.event_id));
        assertEquals(s1, {
          standing: 'accepted',
          grounding: 'evidence',
          origin: 'first.outlier.test',
          received_ts: o1Ts,
        });
        const s2 = await tx.events.getStatus(String(outlier2.event_id));
        assertEquals(s2, {
          standing: 'accepted',
          grounding: 'evidence',
          origin: 'second.outlier.test',
          received_ts: o2Ts,
        });
        for (const ev of [outlier1, outlier2]) {
          assertEquals(await tx.waits.of(String(ev.event_id)), []);
          assertEquals(await tx.segments.positionOf(String(ev.event_id)), null);
          assertEquals(
            await tx.state.eventStateAfter(String(ev.event_id)),
            null,
          );
        }
        const sl = await tx.events.getStatus(String(liveMsg.event_id));
        assertEquals(sl?.grounding, 'grounded');
        assertEquals(sl?.standing, 'accepted');
        assertEquals(await tx.waits.of(String(liveMsg.event_id)), []);
        assert(await tx.segments.positionOf(String(liveMsg.event_id)) !== null);

        // Corrupt boundary evidence was NOT reclassified or promoted.
        const sc = await tx.events.getStatus(String(corruptEv.event_id));
        assertEquals(sc?.standing, 'rejected');
        assertEquals(sc?.grounding, 'evidence');
        const corruptCheck = await resolveEvidenceInTx(
          tx,
          String(corruptEv.event_id),
          getRulebook('11'),
          g.createId,
        );
        assertEquals(corruptCheck, { kind: 'noop' });

        // Transitions: exactly 1 per outlier (with stay=null, offset=null) and 1 for liveMsg.
        const changes = await tx.changes.after(0, 500);
        for (const ev of [outlier1, outlier2]) {
          const tr = changes.filter((c) =>
            c.kind === 'transition' && c.event === String(ev.event_id)
          );
          assertEquals(tr.length, 1);
          const data = JSON.parse(tr[0].data);
          assertEquals(data.stay, null);
          assertEquals(data.offset, null);
          assertEquals(data.grounding, 'evidence');
          assertEquals(data.standing, 'accepted');
        }
        const liveTr = changes.filter((c) =>
          c.kind === 'transition' && c.event === String(liveMsg.event_id)
        );
        assertEquals(liveTr.length, 1);
      });
    } finally {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('2a: genuinely rejected ancestor resolves chained evidence and live dependent fail-closed', async () => {
  await withStore(async (store) => {
    const g = await genesis(store, {
      roomId: '!ev-chain-reject:test',
      joinRule: 'public',
    });
    const server = await makeRemoteServer('remote.test');
    const user = '@rudy:remote.test';
    const plId = await currentKey(g.room, 'm.room.power_levels', '');
    const jrId = await currentKey(g.room, 'm.room.join_rules', '');
    const { fetcher } = fakeFetcher({});
    const deps: RemoteDeps = {
      keys: fakeKeyResolver(server),
      fetcher,
      self: g.signer.serverName,
      limits: { waitMs: 0, limit: 10, budgetMs: 8000 },
      ungroundedMs: 3_600_000,
    };

    const join = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join' },
      prev_events: [g.tipId],
      auth_events: [g.createId, plId, jrId],
      origin_server_ts: 90,
    });
    assertEquals(
      (await ingestRemote(g.room, [join], server.name, deps))[0].outcome,
      'accepted',
    );
    // Unauthorized power_levels change by rudy (PL 0 < state_default 50) -> rejected!
    const badPl = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.power_levels',
      sender: user,
      state_key: '',
      content: { users: { [user]: 100 } },
      prev_events: [String(join.event_id)],
      auth_events: [g.createId, plId, String(join.event_id)],
      origin_server_ts: 100,
    });
    const outlier = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join', displayname: 'uses badPl' },
      prev_events: ['$absent-p'],
      auth_events: [
        g.createId,
        String(badPl.event_id),
        jrId,
        String(join.event_id),
      ],
      origin_server_ts: 110,
    });
    const liveMsg = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'depends on outlier' },
      prev_events: [String(join.event_id)],
      auth_events: [g.createId, plId, String(outlier.event_id)],
      origin_server_ts: 120,
    });

    await g.room.tx(async (tx) => {
      const w = await writeEvidenceInTx(tx, {
        eventId: String(outlier.event_id),
        pdu: outlier,
        origin: server.name,
        rulebook: getRulebook('11'),
        createId: g.createId,
      });
      assertEquals(w.unresolved, true);
    });
    assertEquals(
      (await ingestRemote(g.room, [liveMsg], server.name, deps))[0].outcome,
      'pending',
    );

    // badPl arrives and grounds as genuinely rejected.
    const badOut = await ingestRemote(g.room, [badPl], server.name, deps);
    assertEquals(badOut[0].outcome, 'rejected');

    // outlier must resolve to genuinely rejected evidence and wake liveMsg,
    // which must ground as rejected with zero waits and no timeline position.
    await g.room.tx(async (tx) => {
      assertEquals(await tx.waits.of(String(outlier.event_id)), []);
      assertEquals(
        (await tx.events.getStatus(String(outlier.event_id)))?.standing,
        'rejected',
      );
      assertEquals(
        (await tx.events.getStatus(String(outlier.event_id)))?.grounding,
        'evidence',
      );
      const liveStatus = await tx.events.getStatus(String(liveMsg.event_id));
      assertEquals(liveStatus?.grounding, 'grounded');
      assertEquals(liveStatus?.standing, 'rejected');
      assertEquals(await tx.waits.of(String(liveMsg.event_id)), []);
      assertEquals(
        await tx.segments.positionOf(String(liveMsg.event_id)),
        null,
      );
    });
  });
});

Deno.test('2a: prev first, auth first, both together (dedup), same-drain wake after failed check, redaction & first-writer preservation', async () => {
  await withStore(async (store) => {
    const g = await genesis(store, {
      roomId: '!auth-orderings:test',
      joinRule: 'public',
    });
    const server = await makeRemoteServer('remote.test');
    const user = '@rudy:remote.test';
    const plId = await currentKey(g.room, 'm.room.power_levels', '');
    const jrId = await currentKey(g.room, 'm.room.join_rules', '');
    const { fetcher } = fakeFetcher({});
    const deps: RemoteDeps = {
      keys: fakeKeyResolver(server),
      fetcher,
      self: g.signer.serverName,
      limits: { waitMs: 0, limit: 10, budgetMs: 8000 },
      ungroundedMs: 3_600_000,
    };
    const baseJoin = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join' },
      prev_events: [g.tipId],
      auth_events: [g.createId, plId, jrId],
      origin_server_ts: 90,
    });
    assertEquals(
      (await ingestRemote(g.room, [baseJoin], server.name, deps))[0].outcome,
      'accepted',
    );

    // 1. Prev first, then auth; plus redaction wait preserved across refresh and grounding.
    const prev1 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'prev1' },
      prev_events: [String(baseJoin.event_id)],
      auth_events: [g.createId, plId, String(baseJoin.event_id)],
      origin_server_ts: 100,
    });
    const auth1 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join', displayname: 'auth1' },
      prev_events: [String(baseJoin.event_id)],
      auth_events: [g.createId, plId, jrId, String(baseJoin.event_id)],
      origin_server_ts: 101,
    });
    const child1 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'prev-first-then-auth' },
      prev_events: [String(prev1.event_id)],
      auth_events: [g.createId, plId, String(auth1.event_id)],
      origin_server_ts: 102,
    });
    const out1 = await ingestRemote(
      g.room,
      [child1],
      'first.origin.test',
      deps,
    );
    assertEquals(out1[0].outcome, 'pending');
    assertEquals(out1[0].unresolved, 'both');

    let firstReceivedTs = 0;
    let firstExpiry = 0;
    await g.room.tx(async (tx) => {
      const st = (await tx.events.getStatus(String(child1.event_id)))!;
      firstReceivedTs = st.received_ts;
      const waits = await tx.waits.of(String(child1.event_id));
      assertEquals(waits.map((w) => w.kind).sort(), ['auth', 'prev']);
      firstExpiry = waits[0].expires!;
      // Attach an unrelated redaction wait owned by child1.
      await tx.waits.add({
        missing: '$unrelated-redaction-target',
        waiting: String(child1.event_id),
        kind: 'redaction',
        since: 1000,
        expires: null,
        state: 'pending',
      });
    });

    // Verify retained first-writer PDU is checked before selecting dependencies:
    // even if a redelivered object carries altered fields (e.g. a different
    // third_party_invite or content), ingestInTx uses the retained first-writer
    // PDU bytes and preserves its exact stored JSON.
    const storedBefore = await g.room.tx((tx) =>
      tx.events.stored(String(child1.event_id))
    );
    const alteredCopy = {
      ...child1,
      content: { msgtype: 'm.text', body: 'mutated-redelivery-copy' },
    };
    const redelivRes = await g.room.tx((tx) =>
      ingestInTx(tx, g.room.id, alteredCopy, {
        remote: {
          origin: 'second.origin.test',
          self: g.signer.serverName,
          oversized: false,
          ungroundedMs: 3_600_000,
        },
      })
    );
    assertEquals(redelivRes.grounding, 'pending');
    await g.room.tx(async (tx) => {
      assertEquals(
        await tx.events.stored(String(child1.event_id)),
        storedBefore,
      );
      const st = (await tx.events.getStatus(String(child1.event_id)))!;
      assertEquals(st.origin, 'first.origin.test');
      assertEquals(st.received_ts, firstReceivedTs);
      const waits = await tx.waits.of(String(child1.event_id));
      assertEquals(
        waits.map((w) => w.kind).sort(),
        ['auth', 'prev', 'redaction'],
      );
      assertEquals(
        waits.find((w) => w.kind === 'auth')?.expires,
        firstExpiry,
      );
    });

    // Prev arrives first -> prev wait cleared, auth wait & redaction wait kept, no spin.
    await ingestRemote(g.room, [prev1], server.name, deps);
    await g.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(String(child1.event_id)))?.grounding,
        'pending',
      );
      const waits = await tx.waits.of(String(child1.event_id));
      assertEquals(waits.map((w) => w.kind).sort(), ['auth', 'redaction']);
      assertEquals(waits.find((w) => w.kind === 'auth')?.expires, firstExpiry);
    });
    assertEquals(
      await resumeWaits(g.room, { self: g.signer.serverName }, []),
      0,
    );

    // Auth arrives -> child1 grounds preserving first-writer origin/received_ts,
    // and redaction wait is STILL preserved!
    await ingestRemote(g.room, [auth1], server.name, deps);
    await g.room.tx(async (tx) => {
      const st = (await tx.events.getStatus(String(child1.event_id)))!;
      assertEquals(st.grounding, 'grounded');
      assertEquals(st.standing, 'accepted');
      assertEquals(st.origin, 'first.origin.test');
      assertEquals(st.received_ts, firstReceivedTs);
      assertEquals(
        (await tx.waits.of(String(child1.event_id))).map((w) => w.kind),
        ['redaction'],
      );
    });

    // 2. Both prev and auth ready simultaneously -> live job deduplicated across prev & auth.
    const prev2 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'prev2' },
      prev_events: [String(baseJoin.event_id)],
      auth_events: [g.createId, plId, String(baseJoin.event_id)],
      origin_server_ts: 110,
    });
    const auth2 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join', displayname: 'auth2' },
      prev_events: [String(baseJoin.event_id)],
      auth_events: [g.createId, plId, jrId, String(baseJoin.event_id)],
      origin_server_ts: 111,
    });
    const child2 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'both-together' },
      prev_events: [String(prev2.event_id)],
      auth_events: [g.createId, plId, String(auth2.event_id)],
      origin_server_ts: 112,
    });
    assertEquals(
      (await ingestRemote(g.room, [child2], server.name, deps))[0].outcome,
      'pending',
    );
    await g.room.tx(async (tx) => {
      for (const pdu of [prev2, auth2]) {
        await ingestInTx(tx, g.room.id, pdu, {
          remote: {
            origin: server.name,
            self: g.signer.serverName,
            oversized: false,
            ungroundedMs: 3_600_000,
          },
        });
      }
      assertEquals(
        (await tx.waits.of(String(child2.event_id))).filter((w) =>
          w.state === 'ready'
        ).length,
        2,
      );
    });
    const count = await resumeWaits(g.room, { self: g.signer.serverName }, []);
    assertEquals(count, 1);
    await g.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(String(child2.event_id)))?.grounding,
        'grounded',
      );
      const tr = (await tx.changes.after(0, 500)).filter((c) =>
        c.kind === 'transition' && c.event === String(child2.event_id)
      );
      assertEquals(tr.length, 1);
    });

    // 3. Failed readiness check MUST NOT suppress a later wake in the SAME drain!
    // child3 waits on prev3 (already ready, earlier `since`) AND auth3 (pending on
    // auth3Parent, later `since`). In the single drain:
    //   - child3 runs first on prev3 -> fails readiness because auth3 is pending -> defers
    //   - auth3 runs next on auth3Parent -> grounds -> wakes child3's auth wait
    //   - child3 runs AGAIN in the SAME drain and grounds!
    const prev3 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'prev3' },
      prev_events: [String(baseJoin.event_id)],
      auth_events: [g.createId, plId, String(baseJoin.event_id)],
      origin_server_ts: 120,
    });
    const auth3Parent = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'auth3Parent' },
      prev_events: [String(baseJoin.event_id)],
      auth_events: [g.createId, plId, String(baseJoin.event_id)],
      origin_server_ts: 121,
    });
    const auth3 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join', displayname: 'auth3' },
      prev_events: [String(auth3Parent.event_id)],
      auth_events: [g.createId, plId, jrId, String(baseJoin.event_id)],
      origin_server_ts: 122,
    });
    const child3 = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'wakes-after-failed-check' },
      prev_events: [String(prev3.event_id)],
      auth_events: [g.createId, plId, String(auth3.event_id)],
      origin_server_ts: 123,
    });
    await g.room.tx(async (tx) => {
      // Insert child3 with earlier since=100 so it is popped BEFORE auth3 (since=200)!
      await tx.events.insert(String(child3.event_id), child3);
      await tx.events.setStatus(String(child3.event_id), {
        standing: 'rejected',
        grounding: 'pending',
        origin: server.name,
        received_ts: 100,
      });
      await tx.waits.add({
        missing: String(prev3.event_id),
        waiting: String(child3.event_id),
        kind: 'prev',
        since: 100,
        expires: 999_999_999,
        state: 'pending',
      });
      await tx.waits.add({
        missing: String(auth3.event_id),
        waiting: String(child3.event_id),
        kind: 'auth',
        since: 100,
        expires: 999_999_999,
        state: 'pending',
      });
      await tx.events.insert(String(auth3.event_id), auth3);
      await tx.events.setStatus(String(auth3.event_id), {
        standing: 'rejected',
        grounding: 'pending',
        origin: server.name,
        received_ts: 200,
      });
      await tx.waits.add({
        missing: String(auth3Parent.event_id),
        waiting: String(auth3.event_id),
        kind: 'prev',
        since: 200,
        expires: 999_999_999,
        state: 'pending',
      });
      // Ground both prev3 and auth3Parent without running resumeWaits yet.
      for (const pdu of [prev3, auth3Parent]) {
        await ingestInTx(tx, g.room.id, pdu, {
          remote: {
            origin: server.name,
            self: g.signer.serverName,
            oversized: false,
            ungroundedMs: 3_600_000,
          },
        });
      }
      const ready = await tx.waits.ready();
      assertEquals(ready.map((w) => w.waiting), [
        String(child3.event_id),
        String(auth3.event_id),
      ]);
    });
    // ONE single resumeWaits call must ground BOTH auth3 and child3!
    await resumeWaits(g.room, { self: g.signer.serverName }, []);
    await g.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(String(auth3.event_id)))?.grounding,
        'grounded',
      );
      const st3 = await tx.events.getStatus(String(child3.event_id));
      assertEquals(st3?.grounding, 'grounded');
      assertEquals(st3?.standing, 'accepted');
      assertEquals(await tx.waits.of(String(child3.event_id)), []);
    });
  });
});

Deno.test('2a: malformed auth references and terminal negatives reject immediately without waiting', async () => {
  await withStore(async (store) => {
    const g = await genesis(store, {
      roomId: '!auth-malformed:test',
      joinRule: 'public',
    });
    const server = await makeRemoteServer('remote.test');
    const user = '@rudy:remote.test';
    const plId = await currentKey(g.room, 'm.room.power_levels', '');
    const jrId = await currentKey(g.room, 'm.room.join_rules', '');
    const { fetcher } = fakeFetcher({});
    const deps: RemoteDeps = {
      keys: fakeKeyResolver(server),
      fetcher,
      self: g.signer.serverName,
      limits: { waitMs: 0, limit: 10, budgetMs: 8000 },
      ungroundedMs: 3_600_000,
    };
    const join = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join' },
      prev_events: [g.tipId],
      auth_events: [g.createId, plId, jrId],
      origin_server_ts: 90,
    });
    assertEquals(
      (await ingestRemote(g.room, [join], server.name, deps))[0].outcome,
      'accepted',
    );
    // A decided rejected event (unauthorized power_levels by rudy).
    const rejectedPl = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.power_levels',
      sender: user,
      state_key: '',
      content: { users: { [user]: 100 } },
      prev_events: [String(join.event_id)],
      auth_events: [g.createId, plId, String(join.event_id)],
      origin_server_ts: 95,
    });
    assertEquals(
      (await ingestRemote(g.room, [rejectedPl], server.name, deps))[0].outcome,
      'rejected',
    );
    // A non-auth event (m.room.message) to test out-of-selection held ref alongside missing auth.
    const plainMsg = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'not an auth event' },
      prev_events: [String(join.event_id)],
      auth_events: [g.createId, plId, String(join.event_id)],
      origin_server_ts: 96,
    });
    assertEquals(
      (await ingestRemote(g.room, [plainMsg], server.name, deps))[0].outcome,
      'accepted',
    );

    const cases: { name: string; auth: string[]; selfRef?: boolean }[] = [
      {
        name: 'malformed reference without $',
        auth: [g.createId, 'not-an-event-id'],
      },
      {
        name: 'duplicate auth ID alongside missing',
        auth: [g.createId, '$dup-missing', '$dup-missing'],
      },
      {
        name: 'missing createId in v11',
        auth: [plId, '$missing-member'],
      },
      {
        name: 'out-of-selection held event alongside missing',
        auth: [g.createId, String(plainMsg.event_id), '$missing-member'],
      },
      {
        name: 'decided rejected auth alongside missing',
        auth: [g.createId, String(rejectedPl.event_id), '$missing-member'],
      },
      {
        name: 'exceeds selection count',
        auth: [g.createId, plId, '$m1', '$m2'],
      },
    ];

    let ts = 200;
    for (const tc of cases) {
      const pdu = await remoteEvent(g.roomId, server, '11', {
        type: 'm.room.message',
        sender: user,
        content: { msgtype: 'm.text', body: tc.name },
        prev_events: [String(join.event_id)],
        auth_events: tc.auth,
        origin_server_ts: ts++,
      });
      const out = await ingestRemote(g.room, [pdu], server.name, deps);
      assertEquals(out[0].outcome, 'rejected', tc.name);
      await g.room.tx(async (tx) => {
        assertEquals(
          (await tx.events.getStatus(String(pdu.event_id)))?.grounding,
          'grounded',
          tc.name,
        );
        assertEquals(await tx.waits.of(String(pdu.event_id)), [], tc.name);
      });
    }

    // Explicit self-reference classification check.
    await g.room.tx(async (tx) => {
      const selfPdu = {
        type: 'm.room.message',
        room_id: g.roomId,
        sender: user,
        content: { msgtype: 'm.text', body: 'self' },
        prev_events: [String(join.event_id)],
        auth_events: [g.createId, '$self-id'],
        depth: 10,
        origin_server_ts: 300,
        hashes: { sha256: 'x' },
        signatures: {},
        event_id: '$self-id',
      } as Pdu;
      const cls = await classifyDeclaredAuth(
        tx,
        selfPdu,
        '$self-id',
        getRulebook('11'),
        g.createId,
      );
      assertEquals(cls.kind, 'malformed');
    });

    // v12: including createId in auth_events alongside a missing auth entry is
    // malformed and rejects immediately instead of waiting forever.
    const g12 = await genesis(store, { version: '12', joinRule: 'public' });
    const join12 = await remoteEvent(g12.roomId, server, '12', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join' },
      prev_events: [g12.tipId],
      auth_events: await authAt(g12.room, {
        type: 'm.room.member',
        sender: user,
        state_key: user,
        content: { membership: 'join' },
      }, g12.tipId),
      origin_server_ts: 100,
    });
    assertEquals(
      (await ingestRemote(g12.room, [join12], server.name, deps))[0].outcome,
      'accepted',
    );
    const badV12 = await remoteEvent(g12.roomId, server, '12', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'v12 forbids create in auth_events' },
      prev_events: [String(join12.event_id)],
      auth_events: [g12.createId, '$missing-v12-member'],
      origin_server_ts: 200,
    });
    const outV12 = await ingestRemote(g12.room, [badV12], server.name, deps);
    assertEquals(outV12[0].outcome, 'rejected');
    await g12.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(String(badV12.event_id)))?.grounding,
        'grounded',
      );
      assertEquals(await tx.waits.of(String(badV12.event_id)), []);
    });
  });
});

Deno.test('2a: zero retention drops missing-auth input with typed unresolved batch outcome and boundary blocked by auth retains prev waits', async () => {
  await withStore(async (store) => {
    const g = await genesis(store, {
      roomId: '!auth-zero-boundary:test',
      joinRule: 'public',
    });
    const server = await makeRemoteServer('remote.test');
    const user = '@rudy:remote.test';
    const plId = await currentKey(g.room, 'm.room.power_levels', '');
    const { fetcher } = fakeFetcher({});
    const zeroDeps: RemoteDeps = {
      keys: fakeKeyResolver(server),
      fetcher,
      self: g.signer.serverName,
      limits: { waitMs: 0, limit: 10, budgetMs: 8000 },
      ungroundedMs: 0,
    };
    const msg = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'zero retention auth' },
      prev_events: [g.tipId],
      auth_events: [g.createId, plId, '$missing-member-event'],
      origin_server_ts: 200,
    });
    const outcomes = await ingestRemote(
      g.room,
      [msg],
      server.name,
      zeroDeps,
      'pushed',
      'zero-auth-batch',
    );
    assertEquals(outcomes[0].outcome, 'dropped');
    assertEquals(outcomes[0].unresolved, 'auth');
    assertEquals(
      await g.room.tx((tx) => tx.events.get(String(msg.event_id))),
      null,
    );
    assertEquals(
      await replayRemoteBatch(
        g.room,
        [msg],
        server.name,
        zeroDeps.self,
        'zero-auth-batch',
      ),
      outcomes,
    );

    // Imported boundary blocked by missing auth: boundary is NOT applied, and
    // BOTH missing prev and missing auth edges are retained!
    const boundaryMsg = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'boundary blocked by auth' },
      prev_events: ['$absent-prev-for-boundary'],
      auth_events: [g.createId, plId, '$absent-auth-for-boundary'],
      origin_server_ts: 210,
    });
    const boundary = await g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      const group = (await tx.state.current(stay.id))!;
      return await tx.state.groupMap(group);
    });
    const res = await g.room.tx((tx) =>
      ingestInTx(tx, g.room.id, boundaryMsg, {
        remote: {
          origin: server.name,
          self: g.signer.serverName,
          oversized: false,
          ungroundedMs: 3_600_000,
          boundary,
        },
      })
    );
    assertEquals(res.grounding, 'pending');
    assertEquals(res.unresolved, 'both');
    await g.room.tx(async (tx) => {
      assertEquals(
        await tx.state.eventStateAfter(String(boundaryMsg.event_id)),
        null,
      );
      const waits = await tx.waits.of(String(boundaryMsg.event_id));
      assertEquals(
        waits.map((w) => [w.kind, w.missing]).sort(),
        [
          ['auth', '$absent-auth-for-boundary'],
          ['prev', '$absent-prev-for-boundary'],
        ],
      );
    });
  });
});

Deno.test('2a: upgrading a prev-only wait without a new receipt carries original finite expiry and does not scan unrelated waits', async () => {
  await withStore(async (store) => {
    const g = await genesis(store, {
      roomId: '!auth-upgrade-wait:test',
      joinRule: 'public',
    });
    const server = await makeRemoteServer('remote.test');
    const user = '@rudy:remote.test';
    const plId = await currentKey(g.room, 'm.room.power_levels', '');
    const parent = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: g.creator,
      content: { msgtype: 'm.text', body: 'parent' },
      prev_events: [g.tipId],
      auth_events: await authAt(g.room, {
        type: 'm.room.message',
        sender: g.creator,
        content: {},
      }, g.tipId),
      origin_server_ts: 150,
    });
    const missingJoinId = '$missing-join-auth';
    const child = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'child' },
      prev_events: [String(parent.event_id)],
      auth_events: [g.createId, plId, missingJoinId],
      origin_server_ts: 200,
    });

    const unrelated = new Set<string>();
    const originalReceivedTs = 123_456;
    const originalExpiry = 999_999_999;
    await g.room.tx(async (tx) => {
      for (let i = 0; i < 32; i++) {
        const id = '$unrelated-auth-' + i;
        unrelated.add(id);
        await tx.events.insert(
          id,
          canonicalJson({
            type: 'm.room.message',
            room_id: g.room.id,
            sender: user,
            depth: 5,
            origin_server_ts: 1000,
            content: { body: 'unrelated' },
            prev_events: [g.tipId],
            auth_events: [g.createId, plId, '$other-missing-' + i],
          }),
        );
        await tx.events.setStatus(id, {
          standing: 'rejected',
          grounding: 'pending',
          origin: 'remote.test',
          received_ts: 1000,
        });
        await tx.waits.add({
          missing: '$other-missing-' + i,
          waiting: id,
          kind: 'auth',
          since: 1000,
          expires: null,
          state: 'pending',
        });
      }
      await tx.events.insert(String(child.event_id), child);
      await tx.events.setStatus(String(child.event_id), {
        standing: 'rejected',
        grounding: 'pending',
        origin: 'first.origin.test',
        received_ts: originalReceivedTs,
      });
      await tx.waits.add({
        missing: String(parent.event_id),
        waiting: String(child.event_id),
        kind: 'prev',
        since: originalReceivedTs,
        expires: originalExpiry,
        state: 'pending',
      });
    });

    await g.room.tx((tx) =>
      ingestInTx(tx, g.room.id, parent, {
        remote: {
          origin: server.name,
          self: g.signer.serverName,
          oversized: false,
          ungroundedMs: 3_600_000,
        },
      })
    );

    const origQuery = Conn.prototype.query;
    let unrelatedReads = 0;
    Conn.prototype.query = function (sql, values) {
      if (
        values?.some((v) => typeof v === 'string' && unrelated.has(v))
      ) unrelatedReads++;
      return origQuery.call(this, sql, values);
    };
    try {
      await afterLocalCommit(
        g.room,
        String(parent.event_id),
        g.signer.serverName,
      );
    } finally {
      Conn.prototype.query = origQuery;
    }

    assertEquals(unrelatedReads, 0);
    await g.room.tx(async (tx) => {
      const status = await tx.events.getStatus(String(child.event_id));
      assertEquals(status?.grounding, 'pending');
      assertEquals(status?.origin, 'first.origin.test');
      assertEquals(status?.received_ts, originalReceivedTs);
      const waits = await tx.waits.of(String(child.event_id));
      assertEquals(waits.length, 1);
      assertEquals(waits[0].missing, missingJoinId);
      assertEquals(waits[0].kind, 'auth');
      assertEquals(waits[0].expires, originalExpiry);
      assertEquals(waits[0].state, 'pending');
    });
    assertEquals(
      await resumeWaits(g.room, { self: g.signer.serverName }, []),
      0,
    );
  });
});

Deno.test('2a: backfill grounding retires prev, auth and evidence-auth waits while preserving redaction waits', async () => {
  await withStore(async (store) => {
    const g = await genesis(store, {
      roomId: '!auth-backfill-retire:test',
      joinRule: 'public',
    });
    const server = await makeRemoteServer('remote.test');
    const user = '@rudy:remote.test';
    const plId = await currentKey(g.room, 'm.room.power_levels', '');
    const jrId = await currentKey(g.room, 'm.room.join_rules', '');
    const { fetcher: emptyFetcher } = fakeFetcher({});
    const baseDeps: RemoteDeps = {
      keys: fakeKeyResolver(server),
      fetcher: emptyFetcher,
      self: g.signer.serverName,
      limits: { waitMs: 0, limit: 10, budgetMs: 8000 },
      ungroundedMs: 3_600_000,
    };
    const join = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join' },
      prev_events: [g.tipId],
      auth_events: [g.createId, plId, jrId],
      origin_server_ts: 90,
    });
    assertEquals(
      (await ingestRemote(g.room, [join], server.name, baseDeps))[0].outcome,
      'accepted',
    );
    const target = await remoteEvent(g.roomId, server, '11', {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'backfilled target' },
      prev_events: [String(join.event_id)],
      auth_events: [g.createId, plId, String(join.event_id)],
      origin_server_ts: 100,
    });
    // Hold target as pending with an auth wait AND an unrelated redaction wait.
    await g.room.tx(async (tx) => {
      await tx.events.insert(String(target.event_id), target);
      await tx.events.setStatus(String(target.event_id), {
        standing: 'rejected',
        grounding: 'pending',
        origin: server.name,
        received_ts: 1000,
      });
      await tx.waits.add({
        missing: '$stale-auth-wait',
        waiting: String(target.event_id),
        kind: 'auth',
        since: 1000,
        expires: 999_999_999,
        state: 'pending',
      });
      await tx.waits.add({
        missing: '$keep-redaction-wait',
        waiting: String(target.event_id),
        kind: 'redaction',
        since: 1000,
        expires: null,
        state: 'pending',
      });
    });

    const { fetcher } = fakeFetcher({ backfill: [target] });
    const res = await backfill(g.room, {
      from: [String(join.event_id)],
      limit: 10,
      via: server.name,
    }, {
      self: g.signer.serverName,
      keys: fakeKeyResolver(server),
      fetcher,
    });
    assertEquals(res.positioned, [String(target.event_id)]);
    await g.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(String(target.event_id)))?.grounding,
        'grounded',
      );
      assertEquals(
        (await tx.waits.of(String(target.event_id))).map((w) => w.kind),
        ['redaction'],
      );
    });

    // Verify roomVersionOf / roomCreateId still agree with openStay.
    const localAfter = await g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      return {
        version: await roomVersionOf(tx, stay.id),
        createId: await roomCreateId(tx, stay.id),
      };
    });
    assertEquals(localAfter, { version: '11', createId: g.createId });
  });
});
