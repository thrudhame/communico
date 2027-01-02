// tests/room-auth-staging.test.ts — item 2b: shared empty/nonempty boundary
// assembly, combined dependency graph over retained unresolved intermediaries,
// bounded staging across BATCH=32, live outlier promotion with typed unresolved
// outcomes, snapshot unresolved chains across restarts, and /event_auth recovery.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import {
  authInputState,
  roomCreateId,
  roomVersionOf,
} from '#engine/room/build.ts';
import type { RemoteDeps } from '#engine/room/deps.ts';
import { writeEvidenceInTx } from '#engine/room/evidence.ts';
import { backfill } from '#engine/room/history.ts';
import { openRoom, roomSchema } from '#engine/room/index.ts';
import { ingestInTx } from '#engine/room/ingest.ts';
import { joinRemote } from '#engine/room/join.ts';
import { ingestRemote } from '#engine/room/remote.ts';
import { installSnapshotBoundary } from '#engine/room/snapshot-install.ts';
import { verifySnapshot } from '#engine/room/snapshot.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import { registerRoom } from '#engine/server/registry.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { recoverRoomWaits } from '#engine/server/startup.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/index.ts';
import { authAt } from './fixtures/auth.ts';
import { genesis } from './fixtures/genesis.ts';
import {
  fakeFetcher,
  fakeKeyResolver,
  makeRemoteServer,
  remoteEvent,
} from './fixtures/remote.ts';
import { makeFakeRoom } from './fixtures/remote-room.ts';
import { testRemoteServer, testSigner } from './fixtures/signer.ts';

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

async function currentStateIds(
  room: Awaited<ReturnType<typeof openRoom>>,
): Promise<string[]> {
  return await room.tx(async (tx) => {
    const stay = (await tx.segments.openStay())!;
    const group = (await tx.state.current(stay.id))!;
    return [...(await tx.state.groupMap(group)).values()];
  });
}

async function currentKeyId(
  room: Awaited<ReturnType<typeof openRoom>>,
  type: string,
  stateKey = '',
): Promise<string> {
  return await room.tx(async (tx) => {
    const stay = (await tx.segments.openStay())!;
    const group = (await tx.state.current(stay.id))!;
    const id = await tx.state.groupKey(group, type, stateKey);
    assert(id !== null, `missing state key ${type}/${stateKey}`);
    return id;
  });
}

async function bootRoom(store: Store, roomId: string) {
  const g = await genesis(store, { roomId, joinRule: 'public' });
  const peer = await makeRemoteServer('remote.test');
  const user = '@rudy:remote.test';
  const deps: RemoteDeps = {
    self: 'test',
    keys: fakeKeyResolver(peer),
    fetcher: fakeFetcher({}).fetcher,
    limits: { waitMs: 0, limit: 100, budgetMs: 8000 },
    ungroundedMs: 60_000,
  };
  const join = await remoteEvent(g.roomId, peer, '11', {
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
  return { g, peer, user, deps, join, joinId: join.event_id! };
}

Deno.test('2b control 1: transient deeper failure lands via valid nearer snapshot; pushed withheld parent never imports', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!c1-nearer:test');
    const state = await currentStateIds(b.g.room);
    const auth = await authAt(
      b.g.room,
      { type: 'm.room.message', sender: b.user, content: {} },
      b.joinId,
    );
    const deep = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'deep tip' },
      prev_events: ['$unknown-root'],
      auth_events: auth,
      depth: 50,
      origin_server_ts: 500,
    });
    const middle = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'middle pulled' },
      prev_events: [deep.event_id!],
      auth_events: auth,
      depth: 51,
      origin_server_ts: 501,
    });
    const child = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'pushed child' },
      prev_events: [middle.event_id!],
      auth_events: auth,
      depth: 52,
      origin_server_ts: 502,
    });
    // Deeper tip state_ids fails transiently (null), nearer pulled middle has a
    // valid nonempty snapshot.
    const f = fakeFetcher({
      missingEvents: [middle],
      stateIds: new Map([
        [middle.event_id!, { pduIds: state, authChainIds: state }],
      ]),
      event: new Map([[deep.event_id!, deep]]),
    });
    b.deps.fetcher = f.fetcher;
    const out = await ingestRemote(b.g.room, [child], b.peer.name, b.deps);
    assertEquals(out[0].outcome, 'accepted');
    await b.g.room.tx(async (tx) => {
      assertEquals(
        (await tx.state.eventStateBefore(middle.event_id!))?.provenance,
        'imported',
      );
      assertEquals(
        (await tx.state.eventStateBefore(child.event_id!))?.provenance,
        'dag',
      );
      assert(await tx.segments.positionOf(child.event_id!));
    });

    // Now test a pushed input whose direct parent is withheld: even if the peer
    // offers a valid state_ids snapshot for the pushed event itself, it must
    // NOT import state on behalf of a pushed event with withheld parent.
    const withheldParentPushed = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'withheld direct parent' },
      prev_events: ['$withheld-direct-parent'],
      auth_events: auth,
      depth: 60,
      origin_server_ts: 600,
    });
    const f2 = fakeFetcher({
      missingEvents: [],
      stateIds: new Map([
        [withheldParentPushed.event_id!, {
          pduIds: state,
          authChainIds: state,
        }],
      ]),
    });
    b.deps.fetcher = f2.fetcher;
    const out2 = await ingestRemote(
      b.g.room,
      [withheldParentPushed],
      b.peer.name,
      b.deps,
    );
    assertEquals(out2[0].outcome, 'pending');
    assertEquals(out2[0].unresolved, 'prev');
    assertEquals(
      out2[0].error,
      'Your server is not divulging the referenced prev_events',
    );
    await b.g.room.tx(async (tx) => {
      assertEquals(
        await tx.state.eventStateBefore(withheldParentPushed.event_id!),
        null,
      );
      assertEquals(
        await tx.segments.positionOf(withheldParentPushed.event_id!),
        null,
      );
    });
  });
});

Deno.test('2b control 2: empty state with definitively missing auth retains corrupt evidence and never promotes', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!c2-corrupt-empty:test');
    const auth = await authAt(
      b.g.room,
      { type: 'm.room.message', sender: b.user, content: {} },
      b.joinId,
    );
    // Give tip a real grounded prev (b.joinId) so we can also prove that even
    // with grounded prevs a later live push NEVER promotes corrupt evidence.
    const tip = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'corrupt tip' },
      prev_events: [b.joinId],
      auth_events: auth,
      depth: 50,
      origin_server_ts: 500,
    });
    const pulled = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'pulled middle' },
      prev_events: [tip.event_id!],
      auth_events: auth,
      depth: 51,
      origin_server_ts: 501,
    });
    const pushed = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'pushed child' },
      prev_events: [pulled.event_id!],
      auth_events: auth,
      depth: 52,
      origin_server_ts: 502,
    });
    const f = fakeFetcher({
      missingEvents: [pulled],
      stateIds: new Map([[tip.event_id!, {
        pduIds: [],
        authChainIds: ['$definitively-missing-auth'],
      }]]),
      event: new Map([
        [tip.event_id!, tip],
        ['$definitively-missing-auth', null], // fakeFetcher returns kind:'absent'
      ]),
    });
    b.deps.fetcher = f.fetcher;
    const first = await ingestRemote(b.g.room, [pushed], b.peer.name, b.deps);
    assertEquals(first[0].outcome, 'pending');
    await b.g.room.tx(async (tx) => {
      const status = await tx.events.getStatus(tip.event_id!);
      assertEquals(status?.standing, 'rejected');
      assertEquals(status?.grounding, 'evidence');
      assertEquals(await tx.waits.of(tip.event_id!), []);
      assertEquals(await tx.state.eventStateAfter(tip.event_id!), null);
      const changes = await tx.changes.after(0, await tx.changes.head());
      const ev = changes.find((c) => c.event === tip.event_id);
      assert(ev);
      assertEquals(JSON.parse(ev.data).rule, 'unverifiable');
    });

    // Retry with valid stateIds and even push tip directly (its prev b.joinId
    // IS grounded!): corrupt negative evidence must NEVER be promoted.
    const state = await currentStateIds(b.g.room);
    b.deps.fetcher = fakeFetcher({
      missingEvents: [pulled],
      stateIds: new Map([[tip.event_id!, {
        pduIds: state,
        authChainIds: state,
      }]]),
      event: new Map([[tip.event_id!, tip]]),
    }).fetcher;
    const retry = await ingestRemote(b.g.room, [tip], b.peer.name, b.deps);
    assertEquals(retry[0].outcome, 'rejected');
    await b.g.room.tx(async (tx) => {
      const status = await tx.events.getStatus(tip.event_id!);
      assertEquals(status?.standing, 'rejected');
      assertEquals(status?.grounding, 'evidence');
      assertEquals(await tx.state.eventStateAfter(tip.event_id!), null);
      assertEquals(await tx.segments.positionOf(tip.event_id!), null);
    });
  });
});

Deno.test('2b control 3: held pending input plus invalid nonempty snapshot returns real indexed outcome, no E_OUTCOME_MISSING', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!c3-held-invalid:test');
    const auth = await authAt(
      b.g.room,
      { type: 'm.room.message', sender: b.user, content: {} },
      b.joinId,
    );
    const held = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'held pending input' },
      prev_events: ['$never-arrives'],
      auth_events: auth,
      depth: 50,
      origin_server_ts: 500,
    });
    // First attempt: stored pending.
    const first = await ingestRemote(
      b.g.room,
      [held],
      b.peer.name,
      b.deps,
      'pulled',
    );
    assertEquals(first[0].outcome, 'pending');
    assertEquals(first[0].unresolved, 'prev');

    // Second attempt: peer supplies an INVALID nonempty snapshot (lacks room
    // create event — only names joinId).
    b.deps.fetcher = fakeFetcher({
      stateIds: new Map([[held.event_id!, {
        pduIds: [b.joinId],
        authChainIds: [b.joinId],
      }]]),
    }).fetcher;
    const second = await ingestRemote(
      b.g.room,
      [held],
      b.peer.name,
      b.deps,
      'pulled',
    );
    assertEquals(second.length, 1);
    assertEquals(second[0].eventId, held.event_id!);
    assertEquals(second[0].outcome, 'pending');
    assertEquals(second[0].error, null);
    await b.g.room.tx(async (tx) => {
      const status = await tx.events.getStatus(held.event_id!);
      assertEquals(status?.grounding, 'pending');
      assertEquals(await tx.state.eventStateBefore(held.event_id!), null);
      assertEquals(await tx.segments.positionOf(held.event_id!), null);
    });
  });
});

Deno.test('2b control 4: empty history state leaves no imported state or unverifiable decision; hostile nonempty state rejects', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!c4-history-empty:test');
    const auth = await authAt(
      b.g.room,
      { type: 'm.room.message', sender: b.user, content: {} },
      b.joinId,
    );
    const oldEmpty = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'old with empty state_ids' },
      prev_events: ['$older-than-empty'],
      auth_events: auth,
      depth: 5,
      origin_server_ts: 50,
    });
    const oldHostile = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'old with hostile state_ids' },
      prev_events: ['$older-than-hostile'],
      auth_events: auth,
      depth: 5,
      origin_server_ts: 51,
    });
    // Backfill with empty state_ids (HTTP 200 { pduIds: [], authChainIds: [] }).
    const resEmpty = await backfill(
      b.g.room,
      { from: [b.joinId], via: b.peer.name, limit: 10 },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({
          backfill: [oldEmpty],
          stateIds: new Map([[oldEmpty.event_id!, {
            pduIds: [],
            authChainIds: [],
          }]]),
        }).fetcher,
      },
    );
    assertEquals(resEmpty.positioned, []);
    await b.g.room.tx(async (tx) => {
      assertEquals(await tx.state.eventStateBefore(oldEmpty.event_id!), null);
      const status = await tx.events.getStatus(oldEmpty.event_id!);
      assertEquals(status?.grounding, 'evidence');
      // Declared auth is valid — MUST NOT be spuriously marked unverifiable.
      assertEquals(status?.standing, 'accepted');
      const changes = await tx.changes.after(0, await tx.changes.head());
      const entry = changes.find((c) => c.event === oldEmpty.event_id);
      assert(entry);
      assertEquals(JSON.parse(entry.data).rule, null);
    });

    // Hostile nonempty state_ids (missing create) still rejects as unverifiable.
    const resHostile = await backfill(
      b.g.room,
      { from: [b.joinId], via: b.peer.name, limit: 10 },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({
          backfill: [oldHostile],
          stateIds: new Map([[oldHostile.event_id!, {
            pduIds: [b.joinId],
            authChainIds: [b.joinId],
          }]]),
        }).fetcher,
      },
    );
    assertEquals(resHostile.positioned, []);
    await b.g.room.tx(async (tx) => {
      assertEquals(await tx.state.eventStateBefore(oldHostile.event_id!), null);
      const status = await tx.events.getStatus(oldHostile.event_id!);
      assertEquals(status?.grounding, 'evidence');
      assertEquals(status?.standing, 'rejected');
      const changes = await tx.changes.after(0, await tx.changes.head());
      const entry = changes.find((c) => c.event === oldHostile.event_id);
      assert(entry);
      assertEquals(JSON.parse(entry.data).rule, 'unverifiable');
    });
  });
});

Deno.test('2b combined graph: misleading depth and held unresolved intermediary over accepted & rejected live siblings across staging batch boundary', async () => {
  for (const batchOverflow of [false, true]) {
    await withStore(async (store) => {
      const b = await bootRoom(
        store,
        batchOverflow ? '!combined-batch:test' : '!combined-direct:test',
      );
      const eve = '@eve:remote.test';
      const joinRulesId = await currentKeyId(b.g.room, 'm.room.join_rules');
      const rudyJoinAuth = await authAt(
        b.g.room,
        {
          type: 'm.room.member',
          sender: b.user,
          state_key: b.user,
          content: { membership: 'join', displayname: 'Rudy A' },
        },
        b.joinId,
      );
      // Accepted live sibling A_ok (rudy updates membership legitimately),
      // given MISLEADINGLY HIGH depth (200) so naive depth-sorting would run
      // dependents before it. cOk has prev_events: [b.joinId], so its ONLY
      // dependency path to A_ok is through held unresolved intermediary B_ok!
      const aOk = await remoteEvent(b.g.roomId, b.peer, '11', {
        type: 'm.room.member',
        sender: b.user,
        state_key: b.user,
        content: { membership: 'join', displayname: 'Rudy A' },
        prev_events: [b.joinId],
        auth_events: rudyJoinAuth,
        depth: 200,
        origin_server_ts: 2000,
      });
      // Rejected live sibling A_bad (eve tries to ban rudy without power level).
      const aBad = await remoteEvent(b.g.roomId, b.peer, '11', {
        type: 'm.room.member',
        sender: eve,
        state_key: b.user,
        content: { membership: 'ban' },
        prev_events: [b.joinId],
        auth_events: [b.g.createId, b.joinId],
        depth: 201,
        origin_server_ts: 2001,
      });
      // Held unresolved intermediaries B_ok (rudy profile update citing A_ok)
      // and B_bad (rudy profile update citing A_bad), with MISLEADINGLY LOW
      // depth (20, 21).
      const bOk = await remoteEvent(b.g.roomId, b.peer, '11', {
        type: 'm.room.member',
        sender: b.user,
        state_key: b.user,
        content: { membership: 'join', displayname: 'Rudy B' },
        prev_events: [aOk.event_id!],
        auth_events: [b.g.createId, joinRulesId, aOk.event_id!],
        depth: 20,
        origin_server_ts: 2002,
      });
      const bBad = await remoteEvent(b.g.roomId, b.peer, '11', {
        type: 'm.room.member',
        sender: b.user,
        state_key: b.user,
        content: { membership: 'join', displayname: 'After bad ban' },
        prev_events: [aBad.event_id!],
        auth_events: [b.g.createId, joinRulesId, aBad.event_id!],
        depth: 21,
        origin_server_ts: 2003,
      });
      // Pre-stage B_ok and B_bad as held unresolved evidence outliers with
      // pinned first-writer timestamps.
      const pinnedTsOk = 123456;
      const pinnedTsBad = 123457;
      await b.g.room.tx(async (tx) => {
        const stay = (await tx.segments.openStay())!;
        const createId = await roomCreateId(tx, stay.id);
        const rulebook = getRulebook(await roomVersionOf(tx, stay.id));
        const r1 = await writeEvidenceInTx(tx, {
          eventId: bOk.event_id!,
          pdu: bOk,
          origin: 'first-writer.test',
          rulebook,
          createId,
          receivedTs: pinnedTsOk,
        });
        const r2 = await writeEvidenceInTx(tx, {
          eventId: bBad.event_id!,
          pdu: bBad,
          origin: 'first-writer.test',
          rulebook,
          createId,
          receivedTs: pinnedTsBad,
        });
        assertEquals(r1.unresolved, true);
        assertEquals(r2.unresolved, true);
      });

      // Descendant live events C_ok (cites B_ok, depth 15!) and C_bad (cites
      // B_bad, depth 16!), delivered in REVERSED order before A_ok and A_bad!
      const cOk = await remoteEvent(b.g.roomId, b.peer, '11', {
        type: 'm.room.message',
        sender: b.user,
        content: { body: 'rudy speaks through held intermediary' },
        prev_events: [b.joinId],
        auth_events: [b.g.createId, bOk.event_id!],
        depth: 15,
        origin_server_ts: 2004,
      });
      const cBad = await remoteEvent(b.g.roomId, b.peer, '11', {
        type: 'm.room.message',
        sender: b.user,
        content: { body: 'depends on rejected intermediary' },
        prev_events: [b.joinId],
        auth_events: [b.g.createId, bBad.event_id!],
        depth: 16,
        origin_server_ts: 2005,
      });

      // When batchOverflow is true, also feed 35 independent evidence events +
      // an evidence event D_ok citing B_ok through /event_auth so staging spans
      // the BATCH=32 boundary while keeping D_ok blocked behind live A_ok -> B_ok!
      const dOk = await remoteEvent(b.g.roomId, b.peer, '11', {
        type: 'm.room.member',
        sender: b.user,
        state_key: b.user,
        content: { membership: 'join', displayname: 'Rudy D evidence' },
        prev_events: [bOk.event_id!],
        auth_events: [b.g.createId, joinRulesId, bOk.event_id!],
        depth: 18,
        origin_server_ts: 2006,
      });
      const extraEvidence: Pdu[] = [];
      if (batchOverflow) {
        const msgAuth = await authAt(
          b.g.room,
          { type: 'm.room.message', sender: b.user, content: {} },
          b.joinId,
        );
        for (let i = 0; i < 35; i++) {
          extraEvidence.push(
            await remoteEvent(b.g.roomId, b.peer, '11', {
              type: 'm.room.topic',
              sender: b.user,
              state_key: `k${i}`,
              content: { topic: `extra-${i}` },
              prev_events: [b.joinId],
              auth_events: msgAuth,
              depth: 30 + i,
              origin_server_ts: 3000 + i,
            }),
          );
        }
        b.deps.fetcher = fakeFetcher({
          eventAuth: new Map([[cOk.event_id!, [...extraEvidence, dOk]]]),
        }).fetcher;
      }

      // Trigger /event_auth on cOk only if batchOverflow (note: when
      // batchOverflow is true, cOk cites dOk so recoveryOwner calls eventAuth).
      const cOkFinal = batchOverflow
        ? await remoteEvent(b.g.roomId, b.peer, '11', {
          type: 'm.room.message',
          sender: b.user,
          content: { body: 'rudy speaks through staged dOk -> held bOk' },
          prev_events: [b.joinId],
          auth_events: [b.g.createId, dOk.event_id!],
          depth: 15,
          origin_server_ts: 2007,
        })
        : cOk;
      if (batchOverflow) {
        b.deps.fetcher = fakeFetcher({
          eventAuth: new Map([[cOkFinal.event_id!, [...extraEvidence, dOk]]]),
        }).fetcher;
      }

      const outcomes = await ingestRemote(
        b.g.room,
        [cBad, cOkFinal, aBad, aOk], // REVERSED order!
        b.peer.name,
        b.deps,
      );
      assertEquals(outcomes.map((o) => o.outcome), [
        'rejected', // cBad
        'accepted', // cOkFinal
        'rejected', // aBad
        'accepted', // aOk
      ]);

      await b.g.room.tx(async (tx) => {
        const stOk = await tx.events.getStatus(bOk.event_id!);
        assertEquals(stOk?.standing, 'accepted');
        assertEquals(stOk?.grounding, 'evidence');
        assertEquals(stOk?.origin, 'first-writer.test');
        assertEquals(stOk?.received_ts, pinnedTsOk);
        assertEquals(await tx.waits.of(bOk.event_id!), []);
        assertEquals(await tx.segments.positionOf(bOk.event_id!), null);

        const stBad = await tx.events.getStatus(bBad.event_id!);
        assertEquals(stBad?.standing, 'rejected');
        assertEquals(stBad?.grounding, 'evidence');
        assertEquals(stBad?.origin, 'first-writer.test');
        assertEquals(stBad?.received_ts, pinnedTsBad);
        assertEquals(await tx.waits.of(bBad.event_id!), []);
        assertEquals(await tx.segments.positionOf(bBad.event_id!), null);

        assert(await tx.segments.positionOf(cOkFinal.event_id!));
        assertEquals(await tx.segments.positionOf(cBad.event_id!), null);
        if (batchOverflow) {
          const stD = await tx.events.getStatus(dOk.event_id!);
          assertEquals(stD?.standing, 'accepted');
          assertEquals(stD?.grounding, 'evidence');
        }
      });

      // Re-sending the same inputs produces known receipts and zero duplicate
      // positions or transitions.
      const headBefore = await b.g.room.tx((tx) => tx.changes.head());
      const again = await ingestRemote(
        b.g.room,
        [cBad, cOkFinal, aBad, aOk],
        b.peer.name,
        b.deps,
      );
      assertEquals(again.map((o) => o.outcome), [
        'known',
        'known',
        'known',
        'known',
      ]);
      assertEquals(await b.g.room.tx((tx) => tx.changes.head()), headBefore);
    });
  }
});

Deno.test('2b outlier promotion: attempted-but-still-unresolved returns pending (not known); promotes once when parent arrives', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!outlier-promote:test');
    const auth = await authAt(
      b.g.room,
      { type: 'm.room.message', sender: b.user, content: {} },
      b.joinId,
    );
    const parent = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'missing parent' },
      prev_events: [b.joinId],
      auth_events: auth,
      depth: 50,
      origin_server_ts: 500,
    });
    const outlier = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'positive outlier' },
      prev_events: [parent.event_id!],
      auth_events: auth,
      depth: 51,
      origin_server_ts: 501,
    });
    const pinnedTs = 555555;
    await b.g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      const res = await writeEvidenceInTx(tx, {
        eventId: outlier.event_id!,
        pdu: outlier,
        origin: 'original-writer.test',
        rulebook: getRulebook(await roomVersionOf(tx, stay.id)),
        createId: await roomCreateId(tx, stay.id),
        receivedTs: pinnedTs,
      });
      assertEquals(res.standing, 'accepted');
      assertEquals(res.unresolved, false);
    });

    // Attempted promotion while parent is still missing: storePending returns
    // receipt:true for evidence, which MUST map to pending (unresolved:'prev'),
    // NEVER 'known'!
    const attempt1 = await ingestRemote(
      b.g.room,
      [outlier],
      b.peer.name,
      b.deps,
    );
    assertEquals(attempt1[0].outcome, 'pending');
    assertEquals(attempt1[0].unresolved, 'prev');
    await b.g.room.tx(async (tx) => {
      const status = await tx.events.getStatus(outlier.event_id!);
      assertEquals(status?.grounding, 'evidence');
      assertEquals(status?.standing, 'accepted');
      assertEquals(status?.received_ts, pinnedTs);
      assertEquals(await tx.segments.positionOf(outlier.event_id!), null);
    });

    // Now ground parent, then push outlier again -> promotes cleanly once!
    const pOut = await ingestRemote(b.g.room, [parent], b.peer.name, b.deps);
    assertEquals(pOut[0].outcome, 'accepted');
    const attempt2 = await ingestRemote(
      b.g.room,
      [outlier],
      b.peer.name,
      b.deps,
    );
    assertEquals(attempt2[0].outcome, 'accepted');
    await b.g.room.tx(async (tx) => {
      const status = await tx.events.getStatus(outlier.event_id!);
      assertEquals(status?.grounding, 'grounded');
      assertEquals(status?.standing, 'accepted');
      assertEquals(status?.origin, 'original-writer.test');
      assertEquals(status?.received_ts, pinnedTs);
      assert(await tx.segments.positionOf(outlier.event_id!));
    });
    // Third push is now genuinely grounded -> 'known'.
    const attempt3 = await ingestRemote(
      b.g.room,
      [outlier],
      b.peer.name,
      b.deps,
    );
    assertEquals(attempt3[0].outcome, 'known');
  });
});

Deno.test('2b unresolved outlier behind held intermediary: /event_auth fetches missing ancestor and grounds child', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!behind-intermediary:test');
    const joinRulesId = await currentKeyId(b.g.room, 'm.room.join_rules');
    const ancestor = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: b.user,
      state_key: b.user,
      content: { membership: 'join', displayname: 'Rudy ancestor' },
      prev_events: [b.joinId],
      auth_events: await authAt(
        b.g.room,
        {
          type: 'm.room.member',
          sender: b.user,
          state_key: b.user,
          content: { membership: 'join', displayname: 'Rudy ancestor' },
        },
        b.joinId,
      ),
      depth: 40,
      origin_server_ts: 400,
    });
    const intermediary = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: b.user,
      state_key: b.user,
      content: { membership: 'join', displayname: 'Held intermediary' },
      prev_events: [ancestor.event_id!],
      auth_events: [b.g.createId, joinRulesId, ancestor.event_id!],
      depth: 41,
      origin_server_ts: 401,
    });
    const child = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'needs ancestor behind held intermediary' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, intermediary.event_id!],
      depth: 42,
      origin_server_ts: 402,
    });
    // Retain intermediary as unresolved evidence waiting on missing ancestor.
    await b.g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      const res = await writeEvidenceInTx(tx, {
        eventId: intermediary.event_id!,
        pdu: intermediary,
        origin: b.peer.name,
        rulebook: getRulebook(await roomVersionOf(tx, stay.id)),
        createId: await roomCreateId(tx, stay.id),
      });
      assertEquals(res.unresolved, true);
    });

    // Pushing intermediary itself while ancestor is still unavailable returns
    // pending (unresolved:'both'), NEVER 'known' or 'rejected'.
    const pushedHeld = await ingestRemote(
      b.g.room,
      [intermediary],
      b.peer.name,
      b.deps,
    );
    assertEquals(pushedHeld[0].outcome, 'pending');
    assertEquals(pushedHeld[0].unresolved, 'both');

    // Now peer serves /event_auth for child returning [ancestor]: network
    // recovery must consult authInputState (NOT groundingOf === 'unknown'),
    // fetch ancestor behind held intermediary, resolve intermediary, and ground
    // child in one transaction!
    const f = fakeFetcher({
      eventAuth: new Map([[child.event_id!, [ancestor]]]),
    });
    b.deps.fetcher = f.fetcher;
    const out = await ingestRemote(b.g.room, [child], b.peer.name, b.deps);
    assertEquals(out[0].outcome, 'accepted');
    assertEquals(f.calls.eventAuth.length, 1);
    await b.g.room.tx(async (tx) => {
      const st = await tx.events.getStatus(intermediary.event_id!);
      assertEquals(st?.standing, 'accepted');
      assertEquals(st?.grounding, 'evidence');
      assertEquals(await tx.waits.of(intermediary.event_id!), []);
      assert(await tx.segments.positionOf(child.event_id!));
    });
  });
});

Deno.test('2b nonempty boundary with unresolved prerequisite is not unverifiable; retry grounds once', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!unresolved-boundary:test');
    const joinRulesId = await currentKeyId(b.g.room, 'm.room.join_rules');
    const bob = '@bob:remote.test';
    const ancestor = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: bob,
      state_key: bob,
      content: { membership: 'join' },
      prev_events: [b.joinId],
      auth_events: await authAt(
        b.g.room,
        {
          type: 'm.room.member',
          sender: bob,
          state_key: bob,
          content: { membership: 'join' },
        },
        b.joinId,
      ),
      depth: 48,
      origin_server_ts: 480,
    });
    const bobProfile = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: bob,
      state_key: bob,
      content: { membership: 'join', displayname: 'Bob state' },
      prev_events: [ancestor.event_id!],
      auth_events: [b.g.createId, joinRulesId, ancestor.event_id!],
      depth: 49,
      origin_server_ts: 490,
    });
    const tip = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'tip over unresolved boundary member' },
      prev_events: ['$unknown-tip-parent'],
      auth_events: await authAt(
        b.g.room,
        { type: 'm.room.message', sender: b.user, content: {} },
        b.joinId,
      ),
      depth: 50,
      origin_server_ts: 500,
    });
    const child = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'child of tip' },
      prev_events: [tip.event_id!],
      auth_events: await authAt(
        b.g.room,
        { type: 'm.room.message', sender: b.user, content: {} },
        b.joinId,
      ),
      depth: 51,
      origin_server_ts: 501,
    });
    const state = await currentStateIds(b.g.room);
    // First attempt: bobProfile is returned in state_ids, but its auth ancestor
    // is omitted (not listed in authChainIds, not held in room). bobProfile
    // lands as unresolved evidence; boundary is 'unresolved' (NOT unverifiable!).
    b.deps.fetcher = fakeFetcher({
      missingEvents: [tip],
      stateIds: new Map([[tip.event_id!, {
        pduIds: [...state, bobProfile.event_id!],
        authChainIds: state,
      }]]),
      event: new Map([[bobProfile.event_id!, bobProfile]]),
    }).fetcher;
    const first = await ingestRemote(b.g.room, [child], b.peer.name, b.deps);
    assertEquals(first[0].outcome, 'pending');
    await b.g.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(tip.event_id!))?.grounding,
        'pending',
      );
      assertEquals(
        (await authInputState(tx, bobProfile.event_id!)).ready,
        false,
      );
      assertEquals(await tx.state.eventStateBefore(tip.event_id!), null);
    });

    // Retry once ancestor is included in authChainIds -> bobProfile resolves,
    // tip imports boundary, child grounds once!
    b.deps.fetcher = fakeFetcher({
      missingEvents: [tip],
      stateIds: new Map([[tip.event_id!, {
        pduIds: [...state, bobProfile.event_id!],
        authChainIds: [...state, ancestor.event_id!],
      }]]),
      event: new Map([
        [bobProfile.event_id!, bobProfile],
        [ancestor.event_id!, ancestor],
      ]),
    }).fetcher;
    const second = await ingestRemote(b.g.room, [child], b.peer.name, b.deps);
    assertEquals(second[0].outcome, 'accepted');
    await b.g.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(tip.event_id!))?.grounding,
        'grounded',
      );
      assertEquals(
        (await tx.state.eventStateBefore(tip.event_id!))?.provenance,
        'imported',
      );
      assert(await tx.segments.positionOf(child.event_id!));
    });
  });
});

Deno.test('2b snapshot/join: missing ancestor key creates evidence-auth waits, closes across restart (accepted & rejected) and blocks stale refreshed snapshot', async () => {
  for (const mode of ['accepted', 'rejected'] as const) {
    const dir = await Deno.makeTempDir();
    try {
      let store = await openStore(config(dir), { schemas: fullSchemas });
      const fr = await makeFakeRoom({ roomId: `!snap-${mode}:remote.test` });
      const eve = '@eve:remote.test';
      const creatorMemberId = fr.afterOf.get(fr.tipId)!.get(
        'm.room.member\0' + fr.creator,
      )!;
      const frJoinRulesId = fr.afterOf.get(fr.tipId)!.get(
        'm.room.join_rules\0',
      )!;
      // Build an ancestor (accepted profile update by creator, or genuinely
      // rejected ban by eve), plus dependent and descendant outliers.
      const ancestor = mode === 'accepted'
        ? await remoteEvent(fr.roomId, fr.server, fr.version, {
          type: 'm.room.member',
          sender: fr.creator,
          state_key: fr.creator,
          content: { membership: 'join', displayname: 'creator ancestor' },
          prev_events: [fr.tipId],
          auth_events: [
            fr.createId,
            frJoinRulesId,
            creatorMemberId,
            fr.afterOf.get(fr.tipId)!.get('m.room.power_levels\0')!,
          ],
          depth: 30,
          origin_server_ts: 300,
        })
        : await remoteEvent(fr.roomId, fr.server, fr.version, {
          type: 'm.room.member',
          sender: eve,
          state_key: fr.creator,
          content: { membership: 'ban' },
          prev_events: [fr.tipId],
          auth_events: [
            fr.createId,
            fr.afterOf.get(fr.tipId)!.get('m.room.power_levels\0')!,
          ],
          depth: 30,
          origin_server_ts: 300,
        });
      const dependent = await remoteEvent(fr.roomId, fr.server, fr.version, {
        type: 'm.room.member',
        sender: fr.creator,
        state_key: fr.creator,
        content: { membership: 'join', displayname: 'dependent' },
        prev_events: [ancestor.event_id!],
        auth_events: [fr.createId, frJoinRulesId, ancestor.event_id!],
        depth: 31,
        origin_server_ts: 301,
      });
      const descendant = await remoteEvent(fr.roomId, fr.server, fr.version, {
        type: 'm.room.member',
        sender: fr.creator,
        state_key: fr.creator,
        content: { membership: 'join', displayname: 'descendant' },
        prev_events: [dependent.event_id!],
        auth_events: [fr.createId, frJoinRulesId, dependent.event_id!],
        depth: 32,
        origin_server_ts: 302,
      });

      const signer = await testSigner();
      const selfKeys = await testRemoteServer();
      const baseKeys = fakeKeyResolver(fr.server, selfKeys);
      // During join, ancestor's key is temporarily unavailable -> dropped at
      // snapshot verification, leaving dependent & descendant unresolved!
      const tempKeys = {
        ...baseKeys,
        eventSignatureStatus: async (
          args: Parameters<
            NonNullable<typeof baseKeys.eventSignatureStatus>
          >[0],
        ) => {
          if (args.pdu.origin_server_ts === 300) {
            return 'key-unavailable' as const;
          }
          if (baseKeys.eventSignatureStatus) {
            return await baseKeys.eventSignatureStatus(args);
          }
          return await baseKeys.verifyEventSignature(args)
            ? 'verified' as const
            : 'invalid' as const;
        },
      };
      const { fetcher } = fakeFetcher({
        makeJoin: (user) => fr.makeJoinAnswer(user),
        sendJoin: (event) =>
          fr.acceptSendJoin(event, (resp) => {
            resp.authChain.push(ancestor, dependent, descendant);
            resp.state.push(descendant);
          }),
      });
      const joined = await joinRemote(store, {
        roomId: fr.roomId,
        user: '@anna:test',
        via: [fr.server.name],
        signer,
        deps: { fetcher, self: 'test', keys: tempKeys },
      });
      await registerRoom(store, fr.roomId);

      // Verify dependent & descendant are rejected/evidence with durable
      // evidence-auth waits and excluded from imported state.
      let room = await openRoom(store, fr.roomId);
      await room.tx(async (tx) => {
        for (
          const [ev, expectedMissing] of [
            [dependent, ancestor.event_id!],
            [descendant, dependent.event_id!],
          ] as const
        ) {
          const st = await tx.events.getStatus(ev.event_id!);
          assertEquals(st?.standing, 'rejected');
          assertEquals(st?.grounding, 'evidence');
          const waits = await tx.waits.of(ev.event_id!);
          assertEquals(
            waits.map((w) => [w.kind, w.missing]),
            [['evidence-auth', expectedMissing]],
          );
          assertEquals(await tx.segments.positionOf(ev.event_id!), null);
        }
      });

      // Later signed live child citing descendant arrives -> stays pending!
      const liveChild = await remoteEvent(fr.roomId, fr.server, fr.version, {
        type: 'm.room.message',
        sender: fr.creator,
        content: { body: 'live child citing snapshot descendant' },
        prev_events: [joined.eventId],
        auth_events: [fr.createId, descendant.event_id!],
        depth: 40,
        origin_server_ts: 400,
      });
      const childOut = await ingestRemote(room, [liveChild], fr.server.name, {
        self: 'test',
        keys: baseKeys,
        fetcher: fakeFetcher({}).fetcher,
        limits: { waitMs: 0, limit: 100, budgetMs: 8000 },
        ungroundedMs: 60_000,
      });
      assertEquals(childOut[0].outcome, 'pending');
      assertEquals(childOut[0].unresolved, 'auth');

      // Refreshed snapshot attempting to install a boundary citing unresolved
      // descendant must be refused at the write cut!
      const verified = await verifySnapshot({
        roomId: fr.roomId,
        roomVersion: fr.version,
        resident: fr.server.name,
        self: 'test',
        keys: baseKeys,
        state: [...fr.afterOf.get(fr.tipId)!.values()].map((id) =>
          fr.events.get(id)!
        ),
        authChain: [...fr.events.values()],
      });
      // Inject unresolved descendant into snapshot map to simulate a refreshed
      // pack trying to assert acceptance over a locally unresolved row.
      const tampered = {
        ...verified,
        snapshot: new Map([
          ...verified.snapshot,
          ['m.room.member\0' + descendant.state_key!, descendant.event_id!],
        ]),
      };
      await assertRejects(
        () =>
          room.tx((tx) =>
            installSnapshotBoundary(tx, {
              roomId: fr.roomId,
              roomVersion: fr.version,
              event: liveChild,
              verified: tampered,
              resident: fr.server.name,
              self: 'test',
              previousStay: null,
            })
          ),
        MatrixError,
        'unresolved or rejected state',
      );

      // Restart store!
      await store.close();
      store = await openStore(config(dir), { schemas: fullSchemas });
      await recoverRoomWaits(store, 'test');
      room = await openRoom(store, fr.roomId);

      // Now verified ancestor arrives as ordinary remote event (grounded on
      // joined.eventId via a fresh copy? Use ancestor with prev [joined.eventId]
      // or write ancestor via ingestRemote with prev_events: [fr.tipId] — wait:
      // fr.tipId is evidence, so deliver ancestor as evidence via writeEvidence
      // + afterRoomCommit OR ingest with grounded prev — let's ground it via
      // /event_auth on a dummy event or direct ingestRemote!).
      // Actually: deliver ancestor via /event_auth when retrying liveChild!
      const retryOut = await ingestRemote(room, [liveChild], fr.server.name, {
        self: 'test',
        keys: baseKeys,
        fetcher: fakeFetcher({
          eventAuth: new Map([[liveChild.event_id!, [ancestor]]]),
        }).fetcher,
        limits: { waitMs: 0, limit: 100, budgetMs: 8000 },
        ungroundedMs: 60_000,
      });
      assertEquals(retryOut[0].outcome, mode);

      const headAfterClose = await room.tx(async (tx) => {
        for (const ev of [dependent, descendant]) {
          const st = await tx.events.getStatus(ev.event_id!);
          assertEquals(st?.standing, mode);
          assertEquals(st?.grounding, 'evidence');
          assertEquals(await tx.waits.of(ev.event_id!), []);
          assertEquals(await tx.segments.positionOf(ev.event_id!), null);
        }
        const childSt = await tx.events.getStatus(liveChild.event_id!);
        assertEquals(childSt?.grounding, 'grounded');
        assertEquals(childSt?.standing, mode);
        assertEquals(
          await tx.segments.positionOf(liveChild.event_id!) !== null,
          mode === 'accepted',
        );
        return await tx.changes.head();
      });

      // Second restart: zero ready waits, zero extra transitions or positions!
      await store.close();
      store = await openStore(config(dir), { schemas: fullSchemas });
      await recoverRoomWaits(store, 'test');
      room = await openRoom(store, fr.roomId);
      assertEquals(await room.tx((tx) => tx.changes.head()), headAfterClose);
      await store.close();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test('2b /event_auth: withheld transitive ancestor, exhausted budget, zero retention and retry ground once', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!event-auth-recovery:test');
    const joinRulesId = await currentKeyId(b.g.room, 'm.room.join_rules');
    const a1 = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: b.user,
      state_key: b.user,
      content: { membership: 'join', displayname: 'Rudy 1' },
      prev_events: [b.joinId],
      auth_events: await authAt(
        b.g.room,
        {
          type: 'm.room.member',
          sender: b.user,
          state_key: b.user,
          content: { membership: 'join', displayname: 'Rudy 1' },
        },
        b.joinId,
      ),
      depth: 30,
      origin_server_ts: 300,
    });
    const a2 = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: b.user,
      state_key: b.user,
      content: { membership: 'join', displayname: 'Rudy 2' },
      prev_events: [a1.event_id!],
      auth_events: [b.g.createId, joinRulesId, a1.event_id!],
      depth: 31,
      origin_server_ts: 301,
    });
    const msg = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'hello after auth recovery' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, a2.event_id!],
      depth: 32,
      origin_server_ts: 302,
    });

    // 1. Exhausted budget + zero retention -> dropped with unresolved:'auth',
    //    no premature rejection, nothing stored.
    const dropped = await ingestRemote(b.g.room, [msg], b.peer.name, {
      ...b.deps,
      limits: { waitMs: 0, limit: 100, budgetMs: 0 },
      ungroundedMs: 0,
      fetcher: fakeFetcher({
        eventAuth: new Map([[msg.event_id!, [a2, a1]]]),
      }).fetcher,
    });
    assertEquals(dropped[0].outcome, 'dropped');
    assertEquals(dropped[0].unresolved, 'auth');
    await b.g.room.tx(async (tx) => {
      assertEquals(await tx.events.get(msg.event_id!), null);
      assertEquals(await tx.events.get(a2.event_id!), null);
    });

    // 2. Withheld transitive ancestor a1 (peer returns only [a2]): a2 lands as
    //    unresolved evidence with evidence-auth wait on a1; msg lands pending
    //    with auth wait on a2 (NO premature rejection!).
    b.deps.fetcher = fakeFetcher({
      eventAuth: new Map([[msg.event_id!, [a2]]]),
    }).fetcher;
    const partial = await ingestRemote(b.g.room, [msg], b.peer.name, b.deps);
    assertEquals(partial[0].outcome, 'pending');
    assertEquals(partial[0].unresolved, 'auth');
    await b.g.room.tx(async (tx) => {
      assertEquals((await authInputState(tx, a2.event_id!)).ready, false);
      assertEquals(
        (await tx.waits.of(a2.event_id!)).map((w) => [w.kind, w.missing]),
        [['evidence-auth', a1.event_id!]],
      );
      assertEquals(
        (await tx.events.getStatus(msg.event_id!))?.grounding,
        'pending',
      );
      assertEquals(await tx.segments.positionOf(msg.event_id!), null);
    });

    // 3. Retry with full chain [a2, a1] -> a1 accepted evidence, a2 resolved,
    //    msg grounds once as accepted!
    b.deps.fetcher = fakeFetcher({
      eventAuth: new Map([[msg.event_id!, [a2, a1]]]),
    }).fetcher;
    const recovered = await ingestRemote(b.g.room, [msg], b.peer.name, b.deps);
    assertEquals(recovered[0].outcome, 'accepted');
    await b.g.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(a2.event_id!))?.standing,
        'accepted',
      );
      assertEquals(
        (await tx.events.getStatus(msg.event_id!))?.grounding,
        'grounded',
      );
      assert(await tx.segments.positionOf(msg.event_id!));
    });
  });
});

Deno.test('review placement: grounded-prev unverifiable tip stays unpositioned across history backfill and shared ingestInTx promoteEvidence, while independent sibling and positive controls place once', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!review-placement-tip:test');
    const auth = await authAt(
      b.g.room,
      { type: 'm.room.message', sender: b.user, content: {} },
      b.joinId,
    );
    const joinRulesId = await currentKeyId(b.g.room, 'm.room.join_rules');

    // Exact grounded-prev tip from control 2: valid prev (b.joinId) and valid
    // declared auth, but definitively missing advertised state_ids auth ->
    // stored rejected as unverifiable evidence.
    const tip = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'corrupt grounded-prev tip' },
      prev_events: [b.joinId],
      auth_events: auth,
      depth: 50,
      origin_server_ts: 500,
    });
    const pulled = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'pulled middle' },
      prev_events: [tip.event_id!],
      auth_events: auth,
      depth: 51,
      origin_server_ts: 501,
    });
    const pushed = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'pushed child' },
      prev_events: [pulled.event_id!],
      auth_events: auth,
      depth: 52,
      origin_server_ts: 502,
    });
    b.deps.fetcher = fakeFetcher({
      missingEvents: [pulled],
      stateIds: new Map([[tip.event_id!, {
        pduIds: [],
        authChainIds: ['$definitively-missing-auth'],
      }]]),
      event: new Map([
        [tip.event_id!, tip],
        ['$definitively-missing-auth', null],
      ]),
    }).fetcher;
    const first = await ingestRemote(b.g.room, [pushed], b.peer.name, b.deps);
    assertEquals(first[0].outcome, 'pending');
    await b.g.room.tx(async (tx) => {
      const st = await tx.events.getStatus(tip.event_id!);
      assertEquals(st?.standing, 'rejected');
      assertEquals(st?.grounding, 'evidence');
      assertEquals(await tx.state.eventStateAfter(tip.event_id!), null);
      assertEquals(await tx.segments.positionOf(tip.event_id!), null);
    });

    // 1. Submit the grounded-prev unverifiable tip as a historical page:
    //    must stay rejected evidence with no state, no position, and no
    //    fabricated 'complete' outcome.
    const histOnly = await backfill(
      b.g.room,
      { from: [tip.event_id!], via: b.peer.name, limit: 10 },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({ backfill: [tip] }).fetcher,
      },
    );
    assertEquals(histOnly.outcome, 'open');
    assertEquals(histOnly.positioned, []);
    await b.g.room.tx(async (tx) => {
      const st = await tx.events.getStatus(tip.event_id!);
      assertEquals(st?.standing, 'rejected');
      assertEquals(st?.grounding, 'evidence');
      assertEquals(await tx.state.eventStateAfter(tip.event_id!), null);
      assertEquals(await tx.segments.positionOf(tip.event_id!), null);
    });

    // 2. Submit tip together with an independently eligible sibling in a
    //    historical page: sibling places once, tip stays unpositioned evidence,
    //    and gap does not fabricate 'complete'.
    const sibling = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'independent eligible sibling' },
      prev_events: [b.joinId],
      auth_events: auth,
      depth: 53,
      origin_server_ts: 503,
    });
    const histMixed = await backfill(
      b.g.room,
      {
        from: [tip.event_id!, sibling.event_id!],
        via: b.peer.name,
        limit: 10,
      },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({ backfill: [tip, sibling] }).fetcher,
      },
    );
    assertEquals(histMixed.outcome, 'filled');
    assertEquals(histMixed.positioned, [sibling.event_id!]);
    await b.g.room.tx(async (tx) => {
      const tipSt = await tx.events.getStatus(tip.event_id!);
      assertEquals(tipSt?.standing, 'rejected');
      assertEquals(tipSt?.grounding, 'evidence');
      assertEquals(await tx.state.eventStateAfter(tip.event_id!), null);
      assertEquals(await tx.segments.positionOf(tip.event_id!), null);
      const sibSt = await tx.events.getStatus(sibling.event_id!);
      assertEquals(sibSt?.standing, 'accepted');
      assertEquals(sibSt?.grounding, 'grounded');
      assert(await tx.segments.positionOf(sibling.event_id!));
    });

    // 3. Direct shared ingest promotion path (promoteEvidence: true) must also
    //    refuse to promote the decided-negative unverifiable tip.
    const headBeforeIngest = await b.g.room.tx((tx) => tx.changes.head());
    const directRes = await b.g.room.tx((tx) =>
      ingestInTx(tx, b.g.roomId, tip, {
        remote: {
          origin: b.peer.name,
          self: 'test',
          oversized: false,
          ungroundedMs: 0,
          promoteEvidence: true,
        },
      })
    );
    assertEquals(directRes.grounding, 'evidence');
    assertEquals(directRes.standing, 'rejected');
    await b.g.room.tx(async (tx) => {
      const st = await tx.events.getStatus(tip.event_id!);
      assertEquals(st?.standing, 'rejected');
      assertEquals(st?.grounding, 'evidence');
      assertEquals(await tx.state.eventStateAfter(tip.event_id!), null);
      assertEquals(await tx.segments.positionOf(tip.event_id!), null);
      assertEquals(await tx.changes.head(), headBeforeIngest);
    });

    // 4. Positive control through shared ingestInTx promoteEvidence: undecided
    //    outlier with held intermediary resolves in dependency order once
    //    ancestor is present and promotes exactly once, preserving first receipt.
    const anc = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: b.user,
      state_key: b.user,
      content: { membership: 'join', displayname: 'anc' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, joinRulesId, b.joinId],
      depth: 60,
      origin_server_ts: 600,
    });
    const mid = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: b.user,
      state_key: b.user,
      content: { membership: 'join', displayname: 'mid' },
      prev_events: [anc.event_id!],
      auth_events: [b.g.createId, joinRulesId, anc.event_id!],
      depth: 61,
      origin_server_ts: 601,
    });
    const posOutlier = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'positive outlier over intermediary' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, mid.event_id!],
      depth: 62,
      origin_server_ts: 602,
    });
    const pinnedTs = 888888;
    await b.g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      const rulebook = getRulebook(await roomVersionOf(tx, stay.id));
      const createId = await roomCreateId(tx, stay.id);
      const rMid = await writeEvidenceInTx(tx, {
        eventId: mid.event_id!,
        pdu: mid,
        origin: 'first.test',
        rulebook,
        createId,
        receivedTs: pinnedTs - 1,
      });
      const rPos = await writeEvidenceInTx(tx, {
        eventId: posOutlier.event_id!,
        pdu: posOutlier,
        origin: 'first.test',
        rulebook,
        createId,
        receivedTs: pinnedTs,
      });
      assertEquals(rMid.unresolved, true);
      assertEquals(rPos.unresolved, true);
    });
    // While ancestor is still missing, promoteEvidence stays undecided/recoverable.
    const undecidedRes = await b.g.room.tx((tx) =>
      ingestInTx(tx, b.g.roomId, posOutlier, {
        remote: {
          origin: b.peer.name,
          self: 'test',
          oversized: false,
          ungroundedMs: 0,
          promoteEvidence: true,
        },
      })
    );
    assertEquals(undecidedRes.grounding, 'evidence');
    assertEquals(undecidedRes.unresolved, 'auth');
    // Now stage ancestor as accepted evidence (without draining waits first)
    // and call ingestInTx promoteEvidence directly: must resolve mid -> posOutlier
    // in dependency order and promote posOutlier once!
    await b.g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      const rulebook = getRulebook(await roomVersionOf(tx, stay.id));
      const createId = await roomCreateId(tx, stay.id);
      const rAnc = await writeEvidenceInTx(tx, {
        eventId: anc.event_id!,
        pdu: anc,
        origin: 'first.test',
        rulebook,
        createId,
      });
      assertEquals(rAnc.standing, 'accepted');
      const promoted = await ingestInTx(tx, b.g.roomId, posOutlier, {
        remote: {
          origin: b.peer.name,
          self: 'test',
          oversized: false,
          ungroundedMs: 0,
          promoteEvidence: true,
        },
      });
      assertEquals(promoted.grounding, 'grounded');
      assertEquals(promoted.standing, 'accepted');
      assertEquals(promoted.receipt, false);
      const midSt = await tx.events.getStatus(mid.event_id!);
      assertEquals(midSt?.standing, 'accepted');
      assertEquals(midSt?.grounding, 'evidence');
      assertEquals(await tx.waits.of(mid.event_id!), []);
      const posSt = await tx.events.getStatus(posOutlier.event_id!);
      assertEquals(posSt?.standing, 'accepted');
      assertEquals(posSt?.grounding, 'grounded');
      assertEquals(posSt?.origin, 'first.test');
      assertEquals(posSt?.received_ts, pinnedTs);
      assert(await tx.segments.positionOf(posOutlier.event_id!));
    });

    // 5. History undecided evidence stays atomic when ancestor missing, and
    //    resolves + places once when ancestor arrives via /event_auth while
    //    preserving first receipt and unrelated redaction waits.
    const hAnc = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: b.user,
      state_key: b.user,
      content: { membership: 'join', displayname: 'hAnc' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, joinRulesId, b.joinId],
      depth: 70,
      origin_server_ts: 700,
    });
    const hOutlier = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'history undecided outlier' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, hAnc.event_id!],
      depth: 71,
      origin_server_ts: 701,
    });
    const hPinnedTs = 999999;
    await b.g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      const res = await writeEvidenceInTx(tx, {
        eventId: hOutlier.event_id!,
        pdu: hOutlier,
        origin: 'hist-first.test',
        rulebook: getRulebook(await roomVersionOf(tx, stay.id)),
        createId: await roomCreateId(tx, stay.id),
        receivedTs: hPinnedTs,
      });
      assertEquals(res.unresolved, true);
      await tx.waits.add({
        missing: '$unrelated-redaction-target',
        waiting: hOutlier.event_id!,
        kind: 'redaction',
        since: hPinnedTs,
        expires: null,
        state: 'pending',
      });
    });
    // Without ancestor: backfill rolls back atomically ('open').
    const hBlocked = await backfill(
      b.g.room,
      { from: [hOutlier.event_id!], via: b.peer.name, limit: 5 },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({ backfill: [hOutlier] }).fetcher,
      },
    );
    assertEquals(hBlocked.outcome, 'open');
    assertEquals(hBlocked.positioned, []);
    // With ancestor via /event_auth: resolves and places once, keeping first
    // receipt and redaction wait intact!
    const hPlaced = await backfill(
      b.g.room,
      { from: [hOutlier.event_id!], via: b.peer.name, limit: 5 },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({
          backfill: [hOutlier],
          eventAuth: new Map([[hOutlier.event_id!, [hAnc]]]),
        }).fetcher,
      },
    );
    assertEquals(hPlaced.outcome, 'complete');
    assertEquals(hPlaced.positioned, [hOutlier.event_id!]);
    await b.g.room.tx(async (tx) => {
      const st = await tx.events.getStatus(hOutlier.event_id!);
      assertEquals(st?.standing, 'accepted');
      assertEquals(st?.grounding, 'grounded');
      assertEquals(st?.origin, 'hist-first.test');
      assertEquals(st?.received_ts, hPinnedTs);
      assert(await tx.segments.positionOf(hOutlier.event_id!));
      assertEquals(
        (await tx.waits.of(hOutlier.event_id!)).map((w) => [w.kind, w.missing]),
        [['redaction', '$unrelated-redaction-target']],
      );
    });
  });
});
