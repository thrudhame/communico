import { assert, assertEquals, assertRejects } from '@std/assert';
import { formatPosition, parsePosition } from '#engine/client/tokens.ts';
import {
  hashToken,
  issueToken,
  revokeDeviceTokens,
} from '#engine/tenant/auth.ts';
import { publishClientSync } from '#engine/client/sync-publication.ts';
import { startHttp } from '#tests/http-app.ts';
import { onEphemeral } from '#engine/server/ephemeral.ts';
import {
  authorityPublication,
  stableAuthorityEpoch,
} from '#engine/facade/authority-publication.ts';
import { bindRole } from '#engine/facade/role.ts';
import { DomainOperations } from '#engine/facade/domain.ts';
import { EMPTY_CUT } from '#engine/facade/protocol.ts';
import { config } from '#engine/config.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { insertMessage } from '#engine/tenant/todevice.ts';
import { createRoom } from '#engine/room/create.ts';
import { openRoom } from '#engine/room/index.ts';
import { setRoomHooks } from '#engine/room/hooks.ts';
import { project } from '#engine/server/project.ts';
import { registerRoom } from '#engine/server/registry.ts';
import { beginRecovery } from '#engine/server/recovery.ts';
import { sanitizeRestoredTenant } from '#engine/tenant/restore.ts';
import { exportReplicaRoom, importReplicaRoom } from '#engine/room/replica.ts';
import { redact } from '#engine/eventid.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
  verifyJson,
} from '#engine/signing-primitives.js';
import { other, sides, withRoamingHttp } from './support/roaming-http.ts';
import { latch, watchdog } from './support/ordering.ts';

type Json = Record<string, unknown>;
const sliding = '/_matrix/client/unstable/org.matrix.simplified_msc3575/sync';
const ordinary = '/_matrix/client/v3/sync';
const request = (
  path: string,
  token: string,
  body?: Json,
  signal?: AbortSignal,
) =>
  new Request('http://x' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + token },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });

function slidingBody(since?: string) {
  return {
    conn_id: 'encryption',
    extensions: { to_device: { enabled: true, since } },
  };
}

for (const issuer of sides) {
  Deno.test(`roaming sync restarts both local streams from a ${issuer} login`, async () => {
    setRoomHooks({ project, register: registerRoom, enroll: () => {} });
    await withRoamingHttp(async (f) => {
      const { pair, home, edge } = f;
      const self = home.tenant.serverName;
      const user = '@alice:' + self;
      const id = 'ROAM';
      await bindRole(home.store, { role: 'home', server: self, node: '' });
      await bindRole(edge.store, {
        role: 'facade',
        server: self,
        node: pair.node.node,
      });
      const staged = f.waitForStage(issuer);
      const login = f.login(issuer, id);
      await Promise.race([staged, login]);
      await f.transfer(issuer);
      const signedIn = await login;
      assertEquals(signedIn.status, 200);
      const token = signedIn.body.access_token;
      assert(typeof token === 'string');
      const domainOwner = new DomainOperations(
        edge.store,
        edge.tenant,
        pair.fp,
        pair.node,
      );
      for (
        const domain of await new DomainOperations(
          home.store,
          home.tenant,
          pair.hp,
        ).bootstrap('alice', pair.pairing, 2)
      ) {
        await pair.client.push(domain, [domain], EMPTY_CUT);
        await domainOwner.apply(pair.fj, domain);
      }
      const { roomId } = await createRoom(home.store, {
        creator: user,
        name: 'Roaming room',
      }, home.tenant.signer());
      const manifest = await exportReplicaRoom(
        await openRoom(home.store, roomId),
        self,
      );
      const key = await importPublicKeyFromRaw(
        matrixBase64(home.tenant.publicB64, 32),
      );
      await importReplicaRoom(edge.store, manifest, {
        self,
        keys: {
          async verifyEventSignature({ server, keyId, roomVersion, pdu }) {
            if (server !== self || keyId !== home.tenant.keyId) return false;
            const signed = redact(pdu as unknown as Json, roomVersion);
            delete signed.event_id;
            signed.signatures = pdu.signatures;
            return await verifyJson(signed, self, keyId, key);
          },
        },
      });
      for (const side of sides) {
        const identity = await deviceIdentity(f[side].tenant, 'alice', id);
        // Seed a locally held target through the real inbox owner. PR 6 owns
        // cross-ingress delivery authority and transport, not this reset test.
        const db = await f[side].store.tenant(self);
        await db.tx((tx) =>
          insertMessage(tx, identity, side, {
            sender: '@sender:example.test',
            type: 'm.test',
            content: { side },
          }, config().e2ee)
        );
        assert(await f[side].tenant.tx((tx) => tx.toDevice.pending(identity)));
      }
      const sync = (side: typeof issuer, since?: string) =>
        f.call(
          side,
          'sync?set_presence=offline' + (since ? '&since=' + since : ''),
          token,
        );
      const slide = (side: typeof issuer, pos?: string, receipt?: string) =>
        f.call(
          side,
          'unstable/org.matrix.simplified_msc3575/sync?set_presence=offline' +
            (pos ? '&pos=' + pos : ''),
          token,
          {
            ...slidingBody(receipt),
            extensions: {
              ...slidingBody(receipt).extensions,
              e2ee: { enabled: true },
            },
            lists: {
              main: {
                ranges: [[0, 0]],
                timeline_limit: 10,
                required_state: [['m.room.name', '']],
                filters: { room_name_like: 'Roaming' },
              },
            },
          },
        );
      const seen = async (
        side: typeof issuer,
        stale?: { since: string; pos: string; receipt: string },
      ) => {
        assertEquals(
          (await f.call(side, 'account/whoami', token)).body.device_id,
          id,
        );
        if (stale) {
          for (
            const refused of [
              await sync(side, stale.since),
              await slide(side, stale.pos, stale.receipt),
            ]
          ) {
            assertEquals([refused.status, refused.body.errcode], [
              400,
              'M_UNKNOWN_POS',
            ]);
          }
          const alias = parsePosition(stale.since)!.payload;
          if (side === 'edge') {
            assertEquals(
              (await sync(side, alias)).body.errcode,
              'M_UNKNOWN_POS',
            );
          } else assertEquals((await sync(side, alias)).status, 200);
          assertEquals(
            (await sync(side, 'v1.not-a-position')).body.errcode,
            'M_INVALID_PARAM',
          );
          assertEquals(
            (await slide(side, 'v1.not-a-position', stale.receipt)).body
              .errcode,
            'M_UNKNOWN_POS',
          );
        }
        const ordinaryReply = await sync(side);
        const slidingReply = await slide(side, undefined, stale?.receipt);
        assertEquals(
          ordinaryReply.status,
          200,
          JSON.stringify(ordinaryReply.body),
        );
        assertEquals(
          slidingReply.status,
          200,
          JSON.stringify(slidingReply.body),
        );
        const sections = ordinaryReply.body.rooms as { join: Json };
        assert(sections.join[roomId]);
        const rooms = slidingReply.body.rooms as Record<string, Json>;
        assert(rooms[roomId]?.initial);
        assertEquals(rooms[roomId].name, 'Roaming room');
        const toDevice = ordinaryReply.body.to_device as Json;
        const { to_device: extension, e2ee } = slidingReply.body.extensions as {
          to_device: Json;
          e2ee: Json;
        };
        const expected = side === issuer ? [{ side }] : [];
        assertEquals(
          (toDevice.events as Json[]).map((e) => e.content),
          expected,
        );
        assertEquals(
          (extension.events as Json[]).map((e) => e.content),
          expected,
        );
        assertEquals(ordinaryReply.body.device_unused_fallback_key_types, []);
        assertEquals(
          Object.hasOwn(e2ee, 'device_unused_fallback_key_types'),
          side === issuer,
          'a peer ingress must not report that the private fallback pool is empty',
        );
        return {
          since: String(ordinaryReply.body.next_batch),
          pos: String(slidingReply.body.pos),
          receipt: String(extension.next_batch),
        };
      };
      const authority = {
        home: authorityPublication(home.server),
        edge: authorityPublication(edge.server),
      };
      const peerSide = other(issuer);
      const beforeFirstUse = stableAuthorityEpoch(authority[peerSide])!;
      const beforeFirstWake = f.wakes.length;
      const imported = await f.call(peerSide, 'account/whoami', token);
      assertEquals([imported.status, imported.body.device_id], [200, id]);
      assertEquals(
        stableAuthorityEpoch(authority[peerSide]),
        beforeFirstUse + 1,
      );
      assertEquals(f.wakes.slice(beforeFirstWake), [
        { side: peerSide, streams: [f.streams[peerSide]] },
      ]);
      const beforeSync = sides.map((side) =>
        stableAuthorityEpoch(authority[side])
      );
      const wakeCount = f.wakes.length;
      const first = await seen(issuer);
      const second = await seen(other(issuer), first);
      assert(
        parsePosition(first.since)!.domain !==
          parsePosition(second.since)!.domain,
      );
      assertEquals(
        parsePosition(second.pos)!.domain,
        parsePosition(second.since)!.domain,
      );
      const continuation = await slide(
        other(issuer),
        second.pos,
        second.receipt,
      );
      assertEquals(continuation.status, 200);
      assertEquals(
        (continuation.body.extensions as { to_device: Json }).to_device.events,
        [],
      );
      const peer = f[other(issuer)];
      const d = await deviceIdentity(peer.tenant, 'alice', id);
      assert(
        await peer.tenant.tx((tx) => tx.toDevice.pending(d)),
        'room restart must not consume private inbox at the peer',
      );
      assertEquals(
        sides.map((side) => stableAuthorityEpoch(authority[side])),
        beforeSync,
        'sync bookkeeping must not publish an authority epoch',
      );
      assertEquals(
        f.wakes.length,
        wakeCount,
        'room sync must not wake idle roaming streams',
      );
    }, true);
  });
}

Deno.test('roaming sync resets sliding room position with an opaque stale inbox receipt still present', async () => {
  const f = await startHttp();
  try {
    const alice = await f.registerTestUser('alice', 'pw');
    const first = await f.matrix(
      request(sliding, alice.access_token!, slidingBody()),
    );
    assertEquals(first.status, 200);
    const body = await first.json();
    const foreign = formatPosition(
      crypto.randomUUID(),
      parsePosition(body.pos)!.payload,
    );
    const refused = await f.matrix(
      request(
        sliding + '?pos=' + foreign,
        alice.access_token!,
        slidingBody(foreign),
      ),
    );
    assertEquals(refused.status, 400);
    assertEquals((await refused.json()).errcode, 'M_UNKNOWN_POS');
    const restarted = await f.matrix(
      request(sliding, alice.access_token!, slidingBody(foreign)),
    );
    assertEquals(
      restarted.status,
      200,
      'omitting pos must restart even when the SDK retains to_device.since',
    );
    const next = await restarted.json();
    assertEquals(
      parsePosition(next.pos)!.domain,
      parsePosition(body.pos)!.domain,
    );
    assertEquals(next.extensions.to_device.events, []);
  } finally {
    await f.close();
  }
});

for (const path of [ordinary, sliding]) {
  for (const cancel of [false, true]) {
    Deno.test(`roaming sync ${cancel ? 'cancels without publishing' : 'rejects revoked session during'} ${path === ordinary ? 'ordinary' : 'sliding'} long poll`, async () => {
      const f = await startHttp();
      try {
        const alice = await f.registerTestUser('alice', 'pw');
        assert(alice.access_token);
        const d = await deviceIdentity(f.app.tenant, 'alice', alice.device_id!);
        const db = await f.app.store.tenant(f.app.tenant.serverName);
        await db.tx((tx) =>
          insertMessage(tx, d, 'unconfirmed', {
            sender: '@sender:example.test',
            type: 'm.test',
            content: { unconfirmed: true },
          }, config().e2ee)
        );
        const body = path === sliding ? slidingBody() : undefined;
        const first = await f.matrix(
          request(path + '?set_presence=offline', alice.access_token, body),
        );
        assertEquals(first.status, 200);
        const { pos, next_batch, extensions } = await first.json();
        const entered = Promise.withResolvers<void>();
        const stop = onEphemeral((db) => {
          if (db.path === f.app.server.path) entered.resolve();
        });
        const controller = new AbortController();
        const poll = f.matrix(request(
          path + '?timeout=1000&set_presence=unavailable' +
            (path === sliding ? '&pos=' + pos : '&since=' + next_batch),
          alice.access_token,
          path === sliding
            ? slidingBody(extensions.to_device.next_batch)
            : undefined,
          controller.signal,
        ));
        try {
          await Promise.race([
            entered.promise,
            poll.then(() => {
              throw new Error('sync returned before presence changed');
            }),
          ]);
          let replacement = alice.access_token;
          if (cancel) {
            controller.abort();
            assertEquals(
              await poll.then(() => 'response', (error) => error.name),
              'AbortError',
            );
          } else {
            await f.app.tenant.tx((tx) =>
              revokeDeviceTokens(tx, alice.device_id!, 'alice')
            );
            const result = await poll;
            assertEquals(
              result.status,
              401,
              'an admitted poll may not publish after its exact session was revoked',
            );
            assertEquals((await result.json()).errcode, 'M_UNKNOWN_TOKEN');
            replacement = await issueToken(f.app.tenant, 'alice', d.deviceId);
          }
          assert(
            await f.app.tenant.tx((tx) => tx.toDevice.pending(d)),
            'abandoned request consumed the inbox',
          );
          const restarted = await f.matrix(request(path, replacement, body));
          assertEquals(restarted.status, 200);
          const next = await restarted.json();
          assertEquals(
            (path === sliding ? next.extensions.to_device : next.to_device)
              .events[0].content,
            { unconfirmed: true },
          );
        } finally {
          stop();
          await poll.catch(() => {});
        }
      } finally {
        await f.close();
      }
    });
  }
}

Deno.test('roaming sync: restore fences old room and inbox receipts without deleting retained inbox', async () => {
  const f = await startHttp();
  try {
    const alice = await f.registerTestUser('alice', 'pw');
    const token = alice.access_token!;
    const d = await deviceIdentity(f.app.tenant, 'alice', alice.device_id!);
    const db = await f.app.store.tenant(f.app.tenant.serverName);
    const event = {
      sender: '@sender:example.test',
      type: 'm.test',
      content: { retained: true },
    };
    await db.tx((tx) =>
      insertMessage(tx, d, 'pre-restore', event, config().e2ee)
    );
    const first = await (await f.matrix(request(ordinary, token))).json();
    const before =
      await (await f.matrix(request(sliding, token, slidingBody()))).json();
    await db.tx(sanitizeRestoredTenant);
    await f.app.server.tx(beginRecovery);
    const oldSliding = await f.matrix(
      request(
        sliding + '?pos=' + before.pos,
        token,
        slidingBody(before.extensions.to_device.next_batch),
      ),
    );
    assertEquals([oldSliding.status, (await oldSliding.json()).errcode], [
      400,
      'M_UNKNOWN_POS',
    ]);
    const [reset, fresh] = await Promise.all([
      f.matrix(request(ordinary + '?since=' + first.next_batch, token)),
      f.matrix(
        request(
          sliding,
          token,
          slidingBody(before.extensions.to_device.next_batch),
        ),
      ),
    ]);
    assertEquals([reset.status, fresh.status], [200, 200]);
    assertEquals((await reset.json()).to_device.events, [event]);
    assertEquals((await fresh.json()).extensions.to_device.events, [event]);
  } finally {
    await f.close();
  }
});

async function checkPublicationRevocation(
  publish: (
    entered: () => void,
    resume: Promise<void>,
    signal: AbortSignal,
  ) => Promise<void>,
  contend: (resume: () => void) => Promise<boolean>,
  watch: typeof watchdog = watchdog,
): Promise<void> {
  const entered = latch();
  const gate = latch();
  const abort = new AbortController();
  const publication = Promise.allSettled([
    publish(entered.release, gate.wait, abort.signal),
  ]);
  try {
    await watch(
      Promise.race([
        entered.wait,
        publication.then(() =>
          assert(entered.released, 'publication did not enter')
        ),
      ]),
      'publication reads the session binding',
    );
    const revokedFirst = await contend(gate.release);
    gate.release();
    const [result] = await publication;
    if (revokedFirst) {
      assert(result.status === 'rejected', 'publication followed revocation');
      if (!(result.reason instanceof MatrixError)) throw result.reason;
      assertEquals([result.reason.status, result.reason.errcode], [
        401,
        'M_UNKNOWN_TOKEN',
      ]);
    } else if (result.status === 'rejected') {
      throw result.reason;
    }
  } finally {
    // Abort an acquisition that never reached the checkpoint. For an entered
    // writer, finish the intended race and drain it before fixture teardown.
    if (!entered.released) abort.abort();
    gate.release();
    await watch(publication, 'publication drains after releasing the gate');
  }
}

Deno.test('sync publication ordering cancels a pre-entry stall before draining', async () => {
  const teardown = latch();
  const failure = new Error('publication did not enter');
  let signal: AbortSignal | undefined;
  const outcome = checkPublicationRevocation(
    async (_entered, _resume, abort) => {
      signal = abort;
      await new Promise<void>((resolve) => {
        abort.addEventListener('abort', () => resolve(), { once: true });
        teardown.wait.then(resolve);
      });
    },
    () => Promise.reject(new Error('stalled publication cannot contend')),
    (task, contract) => {
      if (contract === 'publication reads the session binding') {
        void task.catch(() => {});
        return Promise.reject(failure);
      }
      return task;
    },
  );
  const rejected = assertRejects(() => outcome, Error, failure.message);
  try {
    // Release the mock operation without requiring a real-time watchdog.
    await Promise.resolve();
    await Promise.resolve();
    assert(signal?.aborted, 'pre-entry publication was not cancelled');
  } finally {
    teardown.release();
    await rejected;
  }
});

Deno.test('sync publication ordering accepts fulfillment before or token rejection after revocation', async () => {
  for (const revokedFirst of [false, true]) {
    await checkPublicationRevocation(async (entered, resume) => {
      entered();
      await resume;
      if (revokedFirst) {
        throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'revoked');
      }
    }, (resume) => {
      resume();
      return Promise.resolve(revokedFirst);
    });
  }
});

Deno.test('sync publication ordering rejects unexpected publication failures', async () => {
  for (
    const error of [new Error('inbox failed'), { errcode: 'M_UNKNOWN_TOKEN' }]
  ) {
    const outcome = await Promise.allSettled([
      checkPublicationRevocation(async (entered, resume) => {
        entered();
        await resume;
        throw error;
      }, (resume) => {
        resume();
        return Promise.resolve(!(error instanceof Error));
      }),
    ]);
    assertEquals(outcome[0].status, 'rejected');
  }
});

Deno.test('sync publication ordering drains the publication if revocation fails', async () => {
  const finished = latch();
  const teardown = latch();
  try {
    await assertRejects(
      () =>
        checkPublicationRevocation(async (entered, resume) => {
          entered();
          await Promise.race([resume, teardown.wait]);
          finished.release();
        }, () => Promise.reject(new Error('revoke failed'))),
      Error,
      'revoke failed',
    );
    assert(finished.released, 'publication still held at fixture teardown');
  } finally {
    teardown.release();
    await finished.wait;
  }
});

Deno.test('roaming sync publication is ordered against revocation even after its transaction read the binding', async () => {
  const f = await startHttp();
  try {
    const alice = await f.registerTestUser('alice', 'pw');
    const d = await deviceIdentity(f.app.tenant, 'alice', alice.device_id!);
    const db = await f.app.store.tenant(f.app.tenant.serverName);
    const token = alice.access_token!;
    const identity = {
      localpart: 'alice',
      device: d,
      session: await hashToken(token),
    };
    const event = {
      sender: '@sender:example.test',
      type: 'm.test',
      content: {},
    };
    await db.tx((tx) =>
      insertMessage(tx, d, 'publication', event, config().e2ee)
    );
    const connection = 'publication-order';
    const page = await f.app.tenant.tx((tx) =>
      tx.toDevice.deliverSliding(d, connection, 1, config().e2ee)
    );
    assertEquals(page.events, [event]);
    assert(await f.app.tenant.tx((tx) => tx.toDevice.pending(d)));

    await checkPublicationRevocation(
      (entered, resume, signal) =>
        publishClientSync(f.app, identity, signal, async (tx) => {
          entered();
          await resume;
          await tx.toDevice.acknowledgeSliding(d, connection, page.nextBatch);
        }),
      async (resume) => {
        // Order the writers by what revocation sees in its native transaction,
        // not by promise completion or how long the competing writer takes.
        const revoke = f.app.tenant.tx(async (tx) => {
          const hasUnacknowledgedMessage = await tx.toDevice.pending(d);
          await revokeDeviceTokens(tx, d.deviceId, 'alice');
          return hasUnacknowledgedMessage;
        }, { mode: 'immediate' });
        resume();
        return await revoke;
      },
    );

    const error = await assertRejects(
      () =>
        publishClientSync(f.app, identity, undefined, () =>
          Promise.reject(
            new Error('revoked session reached publication'),
          )),
      MatrixError,
    );
    assertEquals([error.status, error.errcode], [401, 'M_UNKNOWN_TOKEN']);
  } finally {
    await f.close();
  }
});
