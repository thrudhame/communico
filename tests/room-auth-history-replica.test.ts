// tests/room-auth-history-replica.test.ts — item 3: atomic history placement,
// network /event_auth during backfill, first-writer origin/received_ts
// preservation on history promotion, and retained replica applications over
// delayed pending auth and unresolved outliers across reopens.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import { roomCreateId, roomVersionOf } from '#engine/room/build.ts';
import type { RemoteDeps } from '#engine/room/deps.ts';
import { writeEvidenceInTx } from '#engine/room/evidence.ts';
import { backfill } from '#engine/room/history.ts';
import { openRoom, roomSchema } from '#engine/room/index.ts';
import { ingestRemote } from '#engine/room/remote.ts';
import { importReplicaRoom } from '#engine/room/replica-import.ts';
import { exportReplicaRoom } from '#engine/room/replica-export.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import { registerRoom } from '#engine/server/registry.ts';
import { serverSchema } from '#engine/server/schema.ts';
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
import { testRemoteServer } from './fixtures/signer.ts';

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

async function bootRoom(store: Store, roomId: string) {
  const g = await genesis(store, { roomId, joinRule: 'public' });
  await registerRoom(store, g.roomId);
  const peer = await makeRemoteServer('remote.test');
  const selfServer = await testRemoteServer();
  const user = '@rudy:remote.test';
  const deps: RemoteDeps = {
    self: 'test',
    keys: fakeKeyResolver(peer, selfServer),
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
  const generation = await g.room.tx(async (tx) =>
    (await tx.completion.state()).generation
  );
  return {
    g,
    peer,
    selfServer,
    user,
    deps,
    join,
    joinId: join.event_id!,
    generation,
  };
}

Deno.test('3 history: atomic placement for mixed older parent + auth-blocked newer child before and after reopen, plus single-event page and definitive negative', async () => {
  const dir = await Deno.makeTempDir();
  try {
    let store = await openStore(config(dir), { schemas: fullSchemas });
    const b = await bootRoom(store, '!hist-atomic:test');
    const joinRulesId = await currentKeyId(b.g.room, 'm.room.join_rules');
    const msgAuth = await authAt(
      b.g.room,
      { type: 'm.room.message', sender: b.user, content: {} },
      b.joinId,
    );

    // Delayed membership update (valid, signed, initially withheld).
    const membership = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: b.user,
      state_key: b.user,
      content: { membership: 'join', displayname: 'Rudy hist' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, joinRulesId, b.joinId],
      depth: 11,
      origin_server_ts: 110,
    });
    // Older parent (auth ready) -> newer child (auth depends on membership!).
    const olderParent = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'older parent' },
      prev_events: [b.joinId],
      auth_events: msgAuth,
      depth: 12,
      origin_server_ts: 120,
    });
    const newerChild = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'newer auth-blocked child' },
      prev_events: [olderParent.event_id!],
      auth_events: [b.g.createId, membership.event_id!],
      depth: 13,
      origin_server_ts: 130,
    });
    const replicaPhase = {
      attempt: { stage: 'hist-stage', generation: b.generation },
      name: 'history:1',
    };

    // 1. With membership withheld: backfill MUST roll back atomically ->
    //    outcome 'open', zero positions, zero state refs, zero replica phase,
    //    zero live news!
    const headBefore = await b.g.room.tx((tx) => tx.changes.head());
    const attempt1 = await backfill(
      b.g.room,
      {
        from: [newerChild.event_id!],
        via: b.peer.name,
        limit: 10,
        replicaPhase,
      },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({
          backfill: [newerChild, olderParent],
        }).fetcher,
      },
    );
    assertEquals(attempt1, { outcome: 'open', segment: null, positioned: [] });
    await b.g.room.tx(async (tx) => {
      assertEquals(await tx.changes.head(), headBefore);
      assertEquals(await tx.events.get(olderParent.event_id!), null);
      assertEquals(await tx.events.get(newerChild.event_id!), null);
      assertEquals(await tx.segments.positionOf(olderParent.event_id!), null);
      assertEquals(await tx.segments.positionOf(newerChild.event_id!), null);
      assertEquals(
        await tx.replicaApplications.has(
          replicaPhase.attempt,
          replicaPhase.name,
        ),
        false,
      );
      assertEquals(
        await tx.replicaApplications.has(
          replicaPhase.attempt,
          replicaPhase.name + ':partial',
        ),
        false,
      );
    });

    // 2. Single-event auth-blocked page also rolls back cleanly.
    const singleAttempt = await backfill(
      b.g.room,
      { from: [newerChild.event_id!], via: b.peer.name, limit: 1 },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({
          backfill: [newerChild],
          stateIds: new Map(),
        }).fetcher,
      },
    );
    assertEquals(singleAttempt.positioned, []);
    assertEquals(singleAttempt.outcome, 'open');

    // 3. Reopen store and verify no partial state survived; retry with
    //    membership supplied via /event_auth -> complete page positions ONCE in
    //    exact causal order [olderParent, newerChild], zero live news!
    await store.close();
    store = await openStore(config(dir), { schemas: fullSchemas });
    const room = await openRoom(store, b.g.roomId);
    const attempt2 = await backfill(
      room,
      {
        from: [newerChild.event_id!],
        via: b.peer.name,
        limit: 10,
        replicaPhase,
      },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({
          backfill: [newerChild, olderParent],
          eventAuth: new Map([[newerChild.event_id!, [membership]]]),
        }).fetcher,
      },
    );
    assertEquals(attempt2.outcome, 'complete');
    assertEquals(attempt2.positioned, [
      olderParent.event_id!,
      newerChild.event_id!,
    ]);
    assert(attempt2.segment !== null);

    const offsetsBeforeReplay = await room.tx(async (tx) => {
      const p1 = await tx.segments.positionOf(olderParent.event_id!);
      const p2 = await tx.segments.positionOf(newerChild.event_id!);
      assert(p1 && p2);
      assertEquals(p1.segment, attempt2.segment);
      assertEquals(p2.segment, attempt2.segment);
      assert(p1.offset < p2.offset, 'older parent must precede newer child');
      assertEquals(await tx.segments.positionOf(membership.event_id!), null);
      // No live news ('event' change for page items; only 'history').
      const changes = await tx.changes.after(
        headBefore,
        await tx.changes.head(),
      );
      assertEquals(
        changes.filter((c) =>
          (c.event === olderParent.event_id ||
            c.event === newerChild.event_id) && c.kind !== 'history'
        ),
        [],
      );
      assertEquals(
        await tx.replicaApplications.has(
          replicaPhase.attempt,
          replicaPhase.name,
        ),
        true,
      );
      return [p1.offset, p2.offset];
    });

    // Replaying the same page keeps offsets completely stable.
    await backfill(
      room,
      { from: [newerChild.event_id!], via: b.peer.name, limit: 10 },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({
          backfill: [newerChild, olderParent],
        }).fetcher,
      },
    );
    await room.tx(async (tx) => {
      const p1 = await tx.segments.positionOf(olderParent.event_id!);
      const p2 = await tx.segments.positionOf(newerChild.event_id!);
      assertEquals([p1?.offset, p2?.offset], offsetsBeforeReplay);
    });

    // 4. Later definitive negative (genuinely rejected auth) grounds rejected
    //    with no position instead of rolling back forever.
    const badBan = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.member',
      sender: '@eve:remote.test',
      state_key: b.user,
      content: { membership: 'ban' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, b.joinId],
      depth: 14,
      origin_server_ts: 140,
    });
    const childOfBad = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'cites genuinely rejected auth' },
      prev_events: [olderParent.event_id!],
      auth_events: [b.g.createId, badBan.event_id!],
      depth: 15,
      origin_server_ts: 150,
    });
    const negRes = await backfill(
      room,
      { from: [childOfBad.event_id!], via: b.peer.name, limit: 5 },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({
          backfill: [childOfBad],
          eventAuth: new Map([[childOfBad.event_id!, [badBan]]]),
        }).fetcher,
      },
    );
    assertEquals(negRes.positioned, []);
    await room.tx(async (tx) => {
      const st = await tx.events.getStatus(childOfBad.event_id!);
      assertEquals(st?.grounding, 'grounded');
      assertEquals(st?.standing, 'rejected');
      assertEquals(await tx.segments.positionOf(childOfBad.event_id!), null);
    });
    await store.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('3 history: promotion preserves first-writer origin and received_ts', async () => {
  await withStore(async (store) => {
    const b = await bootRoom(store, '!hist-first-writer:test');
    const msgAuth = await authAt(
      b.g.room,
      { type: 'm.room.message', sender: b.user, content: {} },
      b.joinId,
    );
    const ev = await remoteEvent(b.g.roomId, b.peer, '11', {
      type: 'm.room.message',
      sender: b.user,
      content: { body: 'promoted by history' },
      prev_events: [b.joinId],
      auth_events: msgAuth,
      depth: 12,
      origin_server_ts: 120,
    });
    const pinnedTs = 424242;
    await b.g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      await writeEvidenceInTx(tx, {
        eventId: ev.event_id!,
        pdu: ev,
        origin: 'first-origin.test',
        rulebook: getRulebook(await roomVersionOf(tx, stay.id)),
        createId: await roomCreateId(tx, stay.id),
        receivedTs: pinnedTs,
      });
    });
    const res = await backfill(
      b.g.room,
      { from: [ev.event_id!], via: 'second-peer.test', limit: 5 },
      {
        self: 'test',
        keys: b.deps.keys,
        fetcher: fakeFetcher({ backfill: [ev] }).fetcher,
      },
    );
    assertEquals(res.positioned, [ev.event_id!]);
    await b.g.room.tx(async (tx) => {
      const st = await tx.events.getStatus(ev.event_id!);
      assertEquals(st?.grounding, 'grounded');
      assertEquals(st?.standing, 'accepted');
      assertEquals(st?.origin, 'first-origin.test');
      assertEquals(st?.received_ts, pinnedTs);
    });
  });
});

Deno.test('3 replica control: retained event over delayed pending auth stays retryable before and after reopen (direct and pre-ingested variants)', async () => {
  for (const preIngest of [false, true]) {
    const dir = await Deno.makeTempDir();
    try {
      let store = await openStore(config(dir), { schemas: fullSchemas });
      const b = await bootRoom(
        store,
        preIngest ? '!rep-delayed-pre:test' : '!rep-delayed-direct:test',
      );
      const joinRulesId = await currentKeyId(b.g.room, 'm.room.join_rules');
      const creatorMemberId = await currentKeyId(
        b.g.room,
        'm.room.member',
        b.g.creator,
      );
      const msgAuth = await authAt(
        b.g.room,
        { type: 'm.room.message', sender: b.g.creator, content: {} },
        b.joinId,
      );
      // Missing parent -> profile update by creator (delayed pending) ->
      // retained message by creator whose prev is grounded joinId and whose
      // auth cites profile!
      const parent = await remoteEvent(b.g.roomId, b.selfServer, '11', {
        type: 'm.room.message',
        sender: b.g.creator,
        content: { body: 'delayed parent' },
        prev_events: [b.joinId],
        auth_events: msgAuth,
        depth: 20,
        origin_server_ts: 200,
      });
      const profile = await remoteEvent(b.g.roomId, b.selfServer, '11', {
        type: 'm.room.member',
        sender: b.g.creator,
        state_key: b.g.creator,
        content: { membership: 'join', displayname: 'Creator delayed' },
        prev_events: [parent.event_id!],
        auth_events: [b.g.createId, joinRulesId, creatorMemberId],
        depth: 21,
        origin_server_ts: 210,
      });
      const retainedMsg = await remoteEvent(b.g.roomId, b.selfServer, '11', {
        type: 'm.room.message',
        sender: b.g.creator,
        content: { body: 'retained message over pending auth' },
        prev_events: [b.joinId],
        auth_events: [b.g.createId, profile.event_id!],
        depth: 22,
        origin_server_ts: 220,
      });

      // Stage profile as pending (parent missing).
      const pRes = await ingestRemote(
        b.g.room,
        [profile],
        b.peer.name,
        b.deps,
      );
      assertEquals(pRes[0].outcome, 'pending');

      // Variant B: also submit retainedMsg to normal ingestRemote first!
      if (preIngest) {
        const mRes = await ingestRemote(
          b.g.room,
          [retainedMsg],
          b.peer.name,
          b.deps,
        );
        assertEquals(mRes[0].outcome, 'pending');
        assertEquals(mRes[0].unresolved, 'auth');
      }

      const attempt = {
        stage: `retained:${retainedMsg.event_id!}`,
        generation: b.generation,
      };
      const retainedInput = (evidence: Pdu[]) => ({
        roomId: b.g.roomId,
        roomVersion: '11',
        createId: b.g.createId,
        events: [retainedMsg],
        evidence,
        retiredKey: b.selfServer.keyId,
        retiredAt: Number.MAX_SAFE_INTEGER,
        delivery: {
          destinations: () => Promise.resolve(['remote.test']),
        } as unknown as Parameters<typeof importReplicaRoom>[1] extends
          { delivery?: infer D } ? D : never,
        authorize: () => Promise.resolve(false),
      });
      const countDeliveries = async (
        roomHandle: Awaited<ReturnType<typeof openRoom>>,
      ) =>
        await roomHandle.tx(async (tx) =>
          (await tx.changes.after(0, await tx.changes.head())).filter((c) =>
            c.kind === 'delivery' && c.event === retainedMsg.event_id!
          ).length
        );

      // First attempt while parent is missing -> retryable 503, NO receipt,
      // NO timeline position, NO delivery!
      const err1 = await assertRejects(
        () =>
          importReplicaRoom(store, retainedInput([]), {
            self: 'test',
            keys: b.deps.keys,
            attempt,
          }),
        MatrixError,
      );
      assertEquals(err1.status, 503);
      assertEquals(await countDeliveries(b.g.room), 0);
      await b.g.room.tx(async (tx) => {
        assertEquals(await tx.replicaApplications.receipt(attempt), null);
        assertEquals(await tx.segments.positionOf(retainedMsg.event_id!), null);
      });

      // Reopen and retry with SAME stage & generation while still missing ->
      // still retryable, still NO receipt/position/delivery!
      await store.close();
      store = await openStore(config(dir), { schemas: fullSchemas });
      const err2 = await assertRejects(
        () =>
          importReplicaRoom(store, retainedInput([]), {
            self: 'test',
            keys: b.deps.keys,
            attempt,
          }),
        MatrixError,
      );
      assertEquals(err2.status, 503);
      let room = await openRoom(store, b.g.roomId);
      assertEquals(await countDeliveries(room), 0);

      // Now parent arrives via ordinary ingest -> grounds profile (and in
      // preIngest variant, resumeWaits grounds retainedMsg too!).
      const parentOut = await ingestRemote(
        room,
        [parent],
        b.peer.name,
        b.deps,
      );
      assertEquals(parentOut[0].outcome, 'accepted');
      await room.tx(async (tx) => {
        assertEquals(
          (await tx.events.getStatus(profile.event_id!))?.grounding,
          'grounded',
        );
        if (preIngest) {
          assertEquals(
            (await tx.events.getStatus(retainedMsg.event_id!))?.grounding,
            'grounded',
          );
        }
      });

      // Retry with SAME stage & generation -> accepted once, stable position,
      // receipt ('known' if preIngest, 'applied' if direct), 1 delivery!
      await importReplicaRoom(store, retainedInput([]), {
        self: 'test',
        keys: b.deps.keys,
        attempt,
      });
      const posAfter = await room.tx(async (tx) => {
        const rec = await tx.replicaApplications.receipt(attempt);
        assertEquals(rec?.result, {
          disposition: preIngest ? 'known' : 'applied',
          receipt: {
            roomId: b.g.roomId,
            createId: b.g.createId,
            events: [retainedMsg.event_id!],
          },
        });
        const pos = await tx.segments.positionOf(retainedMsg.event_id!);
        assert(pos);
        return pos;
      });
      assertEquals(await countDeliveries(room), 1);

      // Two reopens + idempotent replay -> exact same position, receipt and
      // single delivery!
      for (let i = 0; i < 2; i++) {
        await store.close();
        store = await openStore(config(dir), { schemas: fullSchemas });
        await importReplicaRoom(store, retainedInput([]), {
          self: 'test',
          keys: b.deps.keys,
          attempt,
        });
        room = await openRoom(store, b.g.roomId);
        assertEquals(
          await room.tx((tx) => tx.segments.positionOf(retainedMsg.event_id!)),
          posAfter,
        );
        assertEquals(await countDeliveries(room), 1);
      }
      await store.close();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test('3 replica closure: retained event over unresolved outlier recovers when only missing ancestor is supplied across reopen, with no outlier position', async () => {
  const dir = await Deno.makeTempDir();
  try {
    let store = await openStore(config(dir), { schemas: fullSchemas });
    const b = await bootRoom(store, '!rep-outlier:test');
    const joinRulesId = await currentKeyId(b.g.room, 'm.room.join_rules');
    const creatorMemberId = await currentKeyId(
      b.g.room,
      'm.room.member',
      b.g.creator,
    );
    const ancestor = await remoteEvent(b.g.roomId, b.selfServer, '11', {
      type: 'm.room.member',
      sender: b.g.creator,
      state_key: b.g.creator,
      content: { membership: 'join', displayname: 'Creator ancestor' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, joinRulesId, creatorMemberId],
      depth: 20,
      origin_server_ts: 200,
    });
    const outlier = await remoteEvent(b.g.roomId, b.selfServer, '11', {
      type: 'm.room.member',
      sender: b.g.creator,
      state_key: b.g.creator,
      content: { membership: 'join', displayname: 'Creator outlier' },
      prev_events: [ancestor.event_id!],
      auth_events: [b.g.createId, joinRulesId, ancestor.event_id!],
      depth: 21,
      origin_server_ts: 210,
    });
    const retainedMsg = await remoteEvent(b.g.roomId, b.selfServer, '11', {
      type: 'm.room.message',
      sender: b.g.creator,
      content: { body: 'cites held unresolved outlier' },
      prev_events: [b.joinId],
      auth_events: [b.g.createId, outlier.event_id!],
      depth: 22,
      origin_server_ts: 220,
    });

    // Retain outlier as unresolved evidence waiting on missing ancestor.
    const pinnedTs = 777777;
    await b.g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      const res = await writeEvidenceInTx(tx, {
        eventId: outlier.event_id!,
        pdu: outlier,
        origin: 'snapshot-origin.test',
        rulebook: getRulebook(await roomVersionOf(tx, stay.id)),
        createId: await roomCreateId(tx, stay.id),
        receivedTs: pinnedTs,
      });
      assertEquals(res.unresolved, true);
    });

    const attempt = {
      stage: `outlier:${retainedMsg.event_id!}`,
      generation: b.generation,
    };
    const makeInput = (evidence: Pdu[]) => ({
      roomId: b.g.roomId,
      roomVersion: '11',
      createId: b.g.createId,
      events: [retainedMsg],
      evidence,
      retiredKey: b.selfServer.keyId,
      retiredAt: Number.MAX_SAFE_INTEGER,
      authorize: () => Promise.resolve(false),
    });

    // Attempt 1 without ancestor: retryable, no receipt or position.
    const err = await assertRejects(
      () =>
        importReplicaRoom(store, makeInput([]), {
          self: 'test',
          keys: b.deps.keys,
          attempt,
        }),
      MatrixError,
    );
    assertEquals(err.status, 503);
    await b.g.room.tx(async (tx) => {
      assertEquals(await tx.replicaApplications.receipt(attempt), null);
      assertEquals(await tx.segments.positionOf(retainedMsg.event_id!), null);
    });

    // Reopen store, then retry supplying ONLY [ancestor] (omitting outlier!).
    await store.close();
    store = await openStore(config(dir), { schemas: fullSchemas });
    await importReplicaRoom(store, makeInput([ancestor]), {
      self: 'test',
      keys: b.deps.keys,
      attempt,
    });
    const room = await openRoom(store, b.g.roomId);
    await room.tx(async (tx) => {
      // Outlier resolved as unpositioned evidence, preserving first-writer meta.
      const outSt = await tx.events.getStatus(outlier.event_id!);
      assertEquals(outSt?.standing, 'accepted');
      assertEquals(outSt?.grounding, 'evidence');
      assertEquals(outSt?.origin, 'snapshot-origin.test');
      assertEquals(outSt?.received_ts, pinnedTs);
      assertEquals(await tx.waits.of(outlier.event_id!), []);
      assertEquals(await tx.segments.positionOf(outlier.event_id!), null);
      assertEquals(await tx.segments.positionOf(ancestor.event_id!), null);

      // Retained message grounded once with exact receipt.
      const msgSt = await tx.events.getStatus(retainedMsg.event_id!);
      assertEquals(msgSt?.standing, 'accepted');
      assertEquals(msgSt?.grounding, 'grounded');
      assert(await tx.segments.positionOf(retainedMsg.event_id!));
      assertEquals((await tx.replicaApplications.receipt(attempt))?.result, {
        disposition: 'applied',
        receipt: {
          roomId: b.g.roomId,
          createId: b.g.createId,
          events: [retainedMsg.event_id!],
        },
      });
    });
    await store.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('review placement: replica manifest live promoteEvidence refuses decided-negative evidence while allowing positive control once', async () => {
  const srcDir = await Deno.makeTempDir();
  const dstDir = await Deno.makeTempDir();
  try {
    const srcStore = await openStore(config(srcDir), { schemas: fullSchemas });
    const dstStore = await openStore(config(dstDir), { schemas: fullSchemas });
    try {
      const b = await bootRoom(srcStore, '!review-rep-manifest:test');
      const msgAuth = await authAt(
        b.g.room,
        { type: 'm.room.message', sender: b.user, content: {} },
        b.joinId,
      );
      const target = await remoteEvent(b.g.roomId, b.peer, '11', {
        type: 'm.room.message',
        sender: b.user,
        content: { body: 'manifest live target' },
        prev_events: [b.joinId],
        auth_events: msgAuth,
        depth: 30,
        origin_server_ts: 300,
      });
      const positive = await remoteEvent(b.g.roomId, b.peer, '11', {
        type: 'm.room.message',
        sender: b.user,
        content: { body: 'manifest positive control' },
        prev_events: [b.joinId],
        auth_events: msgAuth,
        depth: 31,
        origin_server_ts: 301,
      });

      // Seed destination with genesis + join via manifest export before target.
      const baseManifest = await exportReplicaRoom(b.g.room, 'test', 0);
      await importReplicaRoom(dstStore, baseManifest, {
        self: 'test',
        keys: b.deps.keys,
      });

      // In source, ground both target and positive so manifest has live steps.
      const srcOut = await ingestRemote(
        b.g.room,
        [target, positive],
        b.peer.name,
        b.deps,
      );
      assertEquals(srcOut.map((o) => o.outcome), ['accepted', 'accepted']);
      const fullManifest = await exportReplicaRoom(b.g.room, 'test', 0);

      // In destination, pre-stage target as decided-negative unverifiable
      // evidence and positive as accepted evidence.
      const dstRoom = await openRoom(dstStore, b.g.roomId);
      await dstRoom.tx(async (tx) => {
        const stay = (await tx.segments.openStay())!;
        const rulebook = getRulebook(await roomVersionOf(tx, stay.id));
        const createId = await roomCreateId(tx, stay.id);
        await writeEvidenceInTx(tx, {
          eventId: target.event_id!,
          pdu: target,
          origin: b.peer.name,
          rulebook,
          createId,
          corrupted: true,
        });
        const posW = await writeEvidenceInTx(tx, {
          eventId: positive.event_id!,
          pdu: positive,
          origin: b.peer.name,
          rulebook,
          createId,
        });
        assertEquals(posW.standing, 'accepted');
      });

      // Importing the manifest containing target MUST refuse to promote target
      // (503 unavailable) and leave target as unpositioned rejected evidence.
      const targetOnlyManifest = {
        ...fullManifest,
        steps: fullManifest.steps.filter((s) => s.eventId === target.event_id!),
      };
      const err = await assertRejects(
        () =>
          importReplicaRoom(dstStore, targetOnlyManifest, {
            self: 'test',
            keys: b.deps.keys,
          }),
        MatrixError,
      );
      assertEquals(err.status, 503);
      await dstRoom.tx(async (tx) => {
        const st = await tx.events.getStatus(target.event_id!);
        assertEquals(st?.standing, 'rejected');
        assertEquals(st?.grounding, 'evidence');
        assertEquals(await tx.state.eventStateAfter(target.event_id!), null);
        assertEquals(await tx.segments.positionOf(target.event_id!), null);
      });

      // Positive control manifest step promotes once cleanly.
      const positiveOnlyManifest = {
        ...fullManifest,
        steps: fullManifest.steps.filter((s) =>
          s.eventId === positive.event_id!
        ),
      };
      await importReplicaRoom(dstStore, positiveOnlyManifest, {
        self: 'test',
        keys: b.deps.keys,
      });
      await dstRoom.tx(async (tx) => {
        const st = await tx.events.getStatus(positive.event_id!);
        assertEquals(st?.standing, 'accepted');
        assertEquals(st?.grounding, 'grounded');
        assert(await tx.segments.positionOf(positive.event_id!));
      });
    } finally {
      await srcStore.close();
      await dstStore.close();
    }
  } finally {
    await Deno.remove(srcDir, { recursive: true });
    await Deno.remove(dstDir, { recursive: true });
  }
});
