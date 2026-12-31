import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import Olm from '@matrix-org/olm';
import { createServer } from 'node:http';
import { config } from '#engine/config.ts';
import {
  AccountSnapshots,
  exportAccountAuth,
  exportSessionAuthority,
} from '#engine/facade/accounts.ts';
import {
  certificatePin,
  enrolledTenant,
  initializeNode,
} from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import { openJournalClient } from '#engine/facade/client.ts';
import { DomainOperations } from '#engine/facade/domain.ts';
import { EgressOwner } from '#engine/facade/egress.ts';
import { HomeEgress } from '#engine/facade/home-egress.ts';
import { linkHandler } from '#engine/facade/link.ts';
import { exportOwnerControl, OwnerControls } from '#engine/facade/ownership.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { peerOperation } from '#engine/facade/peer-data.ts';
import { startPeerMesh } from '#engine/facade/peer-mesh.ts';
import {
  PEER_PREFIX,
  peerInitiator,
  peerPullOf,
} from '#engine/facade/peer-protocol.ts';
import {
  buildSignedPeerRoster,
  savedPeerRoster,
} from '#engine/facade/peer-roster.ts';
import {
  canonicalOperationId,
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  object,
} from '#engine/facade/protocol.ts';
import { exportRoomReplica, RoomReplicas } from '#engine/facade/replication.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import { bindRole } from '#engine/facade/role.ts';
import { ToDeviceOperations } from '#engine/facade/todevice.ts';
import {
  LINK_PREFIX,
  LinkClient,
  startLinkTransport,
} from '#engine/facade/transport.ts';
import { createRoom } from '#engine/room/create.ts';
import { openRoom, roomSchema } from '#engine/room/index.ts';
import { sendLocal } from '#engine/room/ingest.ts';
import { serverSchema } from '#engine/server/schema.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import { openStore } from '#engine/store/index.ts';
import {
  consumeRefreshToken,
  hashToken,
  issueRefreshToken,
  issueToken,
  lookupToken,
} from '#engine/tenant/auth.ts';
import { validateUpload } from '#engine/tenant/e2ee.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { TLS_EXCHANGE } from '#engine/tls/wire.ts';
import { fakeKeyResolver, type RemoteServer } from './fixtures/remote.ts';
import { facadeTls } from './support/facade-tls.ts';
import { listen } from './support/roaming-http.ts';

const server = 'logical.test', user = '@alice:' + server;
const limits = { maxBytes: 1048576, maxItems: 100 };
async function until(check: () => Promise<boolean>, errors: unknown[]) {
  const timeout = AbortSignal.timeout(15000);
  while (!await check()) {
    if (timeout.aborted) {
      throw errors.at(-1) ?? new Error('mesh did not converge');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
async function cluster() {
  const tls = await facadeTls(['edge_a', 'edge_b', 'edge_c']);
  const open = (name: string) =>
    openStore({
      dir: tls.dir + '/' + name,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 16,
      idleseconds: 300,
    }, {
      schemas: { server: serverSchema, tenant: tenantSchema, room: roomSchema },
    });
  const home = await open('home');
  const ht = await openTenant(home, server, { create: true });
  await ht.tx((tx) => tx.users.insert('alice', 'Alice'));
  const hp = new Pairings(
    await home.server(),
    ht.signer(),
    ht.publicB64,
    tls.homePin,
  );
  const errors: unknown[] = [];
  const keys: RemoteServer[] = [];
  const cleanup: Array<() => Promise<void>> = [];
  let offline = false;
  async function edge(name: string) {
    const identity = await tls.identity(name),
      pin = certificatePin(identity.cert);
    const store = await open(name), db = await store.server();
    await bindRole(store, { role: 'facade', server, node: name });
    const node = await initializeNode(db, server, name);
    keys.push({
      name: server,
      keyId: node.keyId,
      kp: {
        publicKey: await importPublicKeyFromRaw(
          matrixBase64(node.publicKey, 32),
        ),
      } as CryptoKeyPair,
    });
    const fp = new Pairings(db, node.signer(), node.publicKey, pin, node);
    const journal = new Journal(db, LINK_SUPPORTED);
    let ready = false;
    const mesh = startPeerMesh({
      store,
      db,
      tls: identity,
      interval: 150,
      limits,
      tenant: () => tenant,
      keys: () => Promise.resolve(fakeKeyResolver(...keys)),
      media: () => undefined,
      active: () => ready ? fp.active() : Promise.resolve(undefined),
      failed: (_, e) => errors.push(e),
    });
    const handle = linkHandler({
      server,
      node: name,
      incarnation: node.incarnation,
      pairings: () => Promise.resolve(fp),
      journal,
      limits,
      peerStatus: async (raw) => {
        await mesh.refresh(raw);
        return mesh.status();
      },
    });
    const transport = await startLinkTransport({
      hostname: '127.0.0.1',
      port: 0,
      tls: identity,
      authorize: (pin) => fp.allowsHome(pin),
      peers: mesh,
      handle,
    });
    let dead = false;
    async function kill() {
      if (dead) return;
      dead = true;
      await mesh.close();
      await transport.close();
      await store.close();
    }
    cleanup.push(kill);
    const bundle = await hp.create({
      node: name,
      url: transport.url,
      facadePin: pin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await fp.accept(bundle);
    const grant = await hp.grant(
      bundle.id,
      await fp.challenge(bundle.id, bundle.secret, tls.homePin),
    );
    await hp.confirm(
      bundle.id,
      await fp.complete(bundle.id, grant, tls.homePin),
    );
    const tenant = await enrolledTenant(store, fp, server, name);
    const owners = new OwnerControls(db, await store.tenant(server), fp, node);
    async function bootstrap() {
      const control = await exportOwnerControl(home, ht, hp, bundle.id);
      await journal.receive('home', [control]);
      await owners.apply(journal, control);
      const auth = await exportAccountAuth(
        home,
        ht,
        hp,
        bundle.id,
        'alice',
        false,
      );
      assert(auth);
      await journal.receive('home', [auth]);
      await new AccountSnapshots(store, tenant, fp, owners).apply(
        journal,
        auth,
      );
      const domains = new DomainOperations(store, tenant, fp, node);
      for (
        const record of await new DomainOperations(home, ht, hp).bootstrap(
          'alice',
          bundle.id,
          2,
        )
      ) {
        await journal.receive('home', [record]);
        await domains.apply(journal, record);
      }
      ready = true;
    }
    async function publish() {
      const cuts = new RoamingCuts(store, tenant, fp, node, {
        pairing: bundle.id,
        selected: new Set(['alice']),
      });
      await cuts.pin(bundle.id, 'alice');
      await cuts.publish(bundle.id);
      return await exportSessionAuthority(
        store,
        tenant,
        fp,
        owners,
        node,
        'alice',
      );
    }
    return {
      node,
      store,
      db,
      fp,
      identity,
      pin,
      tenant,
      mesh,
      bootstrap,
      publish,
      journal,
      kill,
      url: transport.url,
      id: bundle.id,
    };
  }
  async function close() {
    await Promise.all(cleanup.map((fn) => fn()));
    if (!offline) await home.close();
    await tls.close();
  }
  try {
    const a = await edge('edge_a'),
      b = await edge('edge_b'),
      c = await edge('edge_c');
    const edges = [a, b, c];
    for (const e of edges) await e.bootstrap();
    const roster = await buildSignedPeerRoster(
      await home.server(),
      ht.signer(),
    );
    for (const e of edges) {
      let reported: string[] = [];
      const client = await openJournalClient(
        hp,
        e.id,
        tls.home,
        LINK_SUPPORTED,
        {
          read: () => Promise.resolve(undefined),
          record: () => Promise.resolve(),
          roster: () => Promise.resolve(roster),
          peers: (links) => {
            reported = links.map((link) => link.node);
          },
        },
      );
      await client.hello();
      assertEquals(
        reported.sort(),
        edges.filter((other) => other !== e).map((other) => other.node.node),
      );
    }
    await until(
      () =>
        Promise.resolve(
          edges.every((e) =>
            e.mesh.status().filter((p) => p.connected).length === 2
          ),
        ),
      errors,
    );
    return {
      a,
      b,
      c,
      hp,
      home,
      ht,
      roster,
      errors,
      keys,
      close,
      open,
      homePin: tls.homePin,
      async outage() {
        await home.close();
        offline = true;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

Deno.test('mesh: one initiator per pair, strict peer-only mTLS, offline revocation gossip', async () => {
  const f = await cluster();
  try {
    const { a, b, c, roster } = f;
    const nodes = ['d', 'b', 'a', 'e', 'c'];
    assertEquals(
      nodes.flatMap((x) =>
        nodes.filter((y) => x !== y && peerInitiator(x, y) === x)
      ).length,
      10,
    );
    const wire = new LinkClient(a.identity, b);
    for (
      const route of [
        'hello',
        'records',
        'enroll',
        'key-signature',
        TLS_EXCHANGE,
      ]
    ) {
      const response = await wire.fetch(LINK_PREFIX + route, {
        method: 'POST',
        body: '{}',
      });
      assertEquals(response.status, 403);
      assertEquals((await response.json()).code, 'LINK_IDENTITY_MISMATCH');
    }
    const hello = (edge: typeof a) =>
      new LinkClient(edge.identity, b).fetch(PEER_PREFIX + 'hello', {
        method: 'POST',
        body: JSON.stringify({
          node: edge.node.node,
          incarnation: edge.node.incarnation,
          roster,
        }),
      });
    const accepted = await hello(a);
    assertEquals(accepted.status, 200);
    assertEquals((await accepted.json()).roster, roster);
    await assertRejects(
      () => a.mesh.refresh({ ...roster, revision: roster.revision + 1 }),
      LinkError,
    );
    await a.mesh.refresh();
    const retired = b.mesh.signal(c.pin);
    assert(retired && !retired.aborted);
    await f.hp.revokeMany([c.id]);
    const newer = await buildSignedPeerRoster(
      await f.home.server(),
      f.ht.signer(),
    );
    await f.outage();
    await a.mesh.refresh(newer);
    await until(
      async () =>
        (await savedPeerRoster(b.db))?.revision === newer.revision &&
        b.mesh.status().some((p) => p.rosterRevision === newer.revision),
      f.errors,
    );
    assertEquals(b.mesh.status().map((p) => p.node), [a.node.node]);
    assert(retired.aborted);
    await b.mesh.refresh(roster);
    assertEquals((await savedPeerRoster(b.db))?.revision, newer.revision);
    const rejected = await hello(c);
    assertEquals(rejected.status, 403);
    await rejected.body?.cancel();
    const payload = { x: 1 };
    const id = canonicalOperationId(
      c.node.node,
      c.node.incarnation,
      'test',
      payload,
    );
    assertThrows(
      () =>
        peerPullOf({
          ack: [],
          pages: [{
            stream: 'room:x',
            after: 0,
            through: 1,
            operations: [{ type: 'room-replica', id, payload }],
          }],
        }, roster.peers[0]),
      LinkError,
    );
  } finally {
    await f.close();
  }
});

type Cluster = Awaited<ReturnType<typeof cluster>>;
async function verifySurvivingRoute({ home, hp, a, b, c }: Cluster) {
  const db = await home.server(), journal = new Journal(db, LINK_SUPPORTED);
  const destination = 'remote.test';
  const proposal = {
    destination,
    txnId: 'survivor',
    body: JSON.stringify({
      origin: server,
      origin_server_ts: 1,
      pdus: [],
      edus: [],
    }),
  };
  const egress = new HomeEgress(
    db,
    hp,
    journal,
    [a, b, c].map((e) => e.node.node),
    'facade',
    () => {
      throw new Error('unexpected direct dispatch');
    },
    () => {},
    undefined,
    undefined,
    undefined,
    (node) => node === b.node.node,
  );
  await assertRejects(
    () => egress.dispatch(proposal),
    Error,
    'awaits its destination owner',
  );
  const stream = {
    source: 'home',
    incarnation: b.id,
    stream: 'egress:' + destination,
  };
  const page = await journal.page(b.node.node, 'out', stream, 0, limits);
  await b.journal.receive('home', page.records);
  const sent: unknown[] = [];
  const owner = new EgressOwner(b.db, b.fp, (envelope) => {
    sent.push(envelope);
    return Promise.resolve({ pdus: {} });
  }, () => Promise.resolve(true));
  while (
    await owner.apply(b.journal, stream)
  ) { /* Drain the retained proposal. */ }
  const ack = await b.journal.acknowledgement(
    'home',
    stream,
    (await journal.acknowledged(b.node.node, stream)).applied,
    limits,
  );
  await journal.ack(
    b.node.node,
    stream,
    ack.received,
    ack.applied,
    ack.results,
  );
  assertEquals(await egress.dispatch(proposal), { pdus: {} });
  assertEquals(sent, [{ ...proposal, mode: 'facade' }]);
}
async function syncAt(edge: Cluster['a'], token: string, since?: unknown) {
  const client = await listen({
    store: edge.store,
    server: edge.db,
    tenant: edge.tenant,
  });
  const sync = await client.call(
    'sync?set_presence=offline' +
      (since ? '&since=' + encodeURIComponent(String(since)) : ''),
    token,
  ).finally(() => client.close());
  assertEquals(sync.status, 200, JSON.stringify(sync.body));
  assert(
    typeof sync.body.next_batch === 'string' && sync.body.next_batch !== since,
  );
  return sync.body.next_batch;
}
Deno.test('mesh: a dead issuer leaves usable access, sync gap recovery, refresh and batch retirement', async () => {
  const f = await cluster();
  try {
    const { a, b, c } = f;
    const access = await issueToken(a.tenant, 'alice', 'PHONE');
    const refresh = await issueRefreshToken(a.tenant, 'alice', 'PHONE', access);
    assert(refresh.startsWith('cm1.'));
    const refreshHash = await hashToken(refresh);
    const survivorDb = await b.store.tenant(server);
    const initial = await syncAt(a, access);
    await (await f.home.server()).execute(
      'INSERT INTO facade_egress_routes VALUES(?,?,?)',
      ['remote.test', a.node.node, a.id],
    );
    await a.publish();
    await until(
      async () =>
        (await survivorDb.query(
            'SELECT 1 FROM session_authority WHERE hash=? AND refresh=1 AND access_hash IS NOT NULL',
            [refreshHash],
          )).length === 1 &&
        !!await lookupToken(b.tenant, access).catch(() => null) &&
        !!await lookupToken(c.tenant, access).catch(() => null),
      f.errors,
    );
    await a.kill();
    await syncAt(b, access, initial);
    await verifySurvivingRoute(f);
    const rotated = await consumeRefreshToken(b.tenant, refresh);
    assertEquals(
      (await lookupToken(b.tenant, rotated.accessToken))?.device_id,
      'PHONE',
    );
    const tablet = await issueToken(b.tenant, 'alice', 'SURVIVOR');
    assert(await lookupToken(b.tenant, tablet));
    const device = await deviceIdentity(b.tenant, 'alice', 'SURVIVOR');
    await b.tenant.tx((tx) =>
      tx.e2ee.upload(
        device,
        validateUpload(
          { one_time_keys: { 'curve25519:surviving': 'surviving-key' } },
          user,
          'SURVIVOR',
          config().e2ee,
        ),
      )
    );
    assert(
      await b.tenant.tx((tx) =>
        tx.e2ee.claim('alice', 'SURVIVOR', 'curve25519')
      ),
    );
    const { roomId } = await createRoom(b.store, {
      creator: user,
      version: '11',
    }, b.node.signer());
    const room = await openRoom(b.store, roomId);
    const sent = await sendLocal(room, {
      sender: user,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'after failover' },
    }, b.node.signer());
    assert(await exportRoomReplica(b.store, room, server, 'home', b.id));
    await until(
      async () =>
        (await c.store.rooms()).includes(roomId) &&
        !!await (await openRoom(c.store, roomId)).tx((tx) =>
          tx.events.get(sent.eventId)
        ),
      f.errors,
    );
    await c.kill();
    assertEquals((await f.hp.revokeMany([a.id, c.id])).length, 2);
    assertEquals(
      (await buildSignedPeerRoster(await f.home.server(), f.ht.signer())).peers
        .map((p) => p.node),
      [b.node.node],
    );
  } finally {
    await f.close();
  }
});

/** Drop a real in-flight client connection after durable acceptance, before
 * returning an event ID. No successful client reply can drive replication. */
async function loseReply<T>(
  token: string,
  content: Record<string, string>,
  accept: (body: Record<string, string>) => Promise<T>,
) {
  const accepted = Promise.withResolvers<T>();
  const listener = createServer(async (req, res) => {
    try {
      assertEquals(req.headers.authorization, 'Bearer ' + token);
      let data = '';
      for await (const chunk of req) data += chunk;
      accepted.resolve(await accept(JSON.parse(data)));
    } catch (error) {
      accepted.reject(error);
    } finally {
      res.destroy();
    }
  });
  await new Promise<void>((resolve) =>
    listener.listen(0, '127.0.0.1', resolve)
  );
  try {
    const addr = listener.address();
    assert(addr && typeof addr !== 'string');
    const request = fetch(`http://127.0.0.1:${addr.port}/send`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify(content),
    });
    const [result] = await Promise.all([
      accepted.promise,
      assertRejects(() => request),
    ]);
    return result;
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

Deno.test('mesh: offline fresh Olm delivery, Megolm PDU, lost reply and Home replay converge', async () => {
  await Olm.init();
  const f = await cluster();
  const alice = new Olm.Account(),
    bob = new Olm.Account(),
    outbound = new Olm.Session(),
    inbound = new Olm.Session(),
    group = new Olm.OutboundGroupSession(),
    received = new Olm.InboundGroupSession();
  try {
    const { a, b, c } = f;
    await f.outage();
    const access = await issueToken(a.tenant, 'alice', 'PHONE');
    const initial = await syncAt(a, access);
    await issueToken(b.tenant, 'alice', 'TABLET');
    await a.publish();
    await b.publish();
    const phone = await deviceIdentity(a.tenant, 'alice', 'PHONE'),
      tablet = await deviceIdentity(b.tenant, 'alice', 'TABLET');
    alice.create();
    bob.create();
    bob.generate_one_time_keys(1);
    const one = JSON.parse(bob.one_time_keys()).curve25519;
    await b.tenant.tx((tx) =>
      tx.e2ee.upload(
        tablet,
        validateUpload(
          {
            one_time_keys: Object.fromEntries(
              Object.entries(one).map(([id, key]) => ['curve25519:' + id, key]),
            ),
          },
          user,
          'TABLET',
          config().e2ee,
        ),
      )
    );
    const claimed = await b.tenant.tx((tx) =>
      tx.e2ee.claim('alice', 'TABLET', 'curve25519')
    );
    assert(claimed);
    assertEquals(
      await b.tenant.tx((tx) => tx.e2ee.claim('alice', 'TABLET', 'curve25519')),
      null,
    );
    const curve = JSON.parse(bob.identity_keys()).curve25519;
    outbound.create_outbound(alice, curve, String(Object.values(claimed)[0]));
    group.create();
    const { roomId } = await createRoom(a.store, {
      creator: user,
      version: '11',
      initial_state: [{
        type: 'm.room.encryption',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      }],
    }, a.node.signer());
    const encrypted = {
      algorithm: 'm.olm.v1.curve25519-aes-sha2',
      sender_key: JSON.parse(alice.identity_keys()).curve25519,
      ciphertext: {
        [curve]: outbound.encrypt(
          JSON.stringify({
            type: 'm.room_key',
            roomId,
            key: group.session_key(),
          }),
        ),
      },
    };
    await a.tenant.tx((tx) =>
      tx.toDevice.send(
        phone,
        server,
        'm.room.encrypted',
        'new',
        'source',
        [{ user, id: 'TABLET', content: encrypted }],
        config().e2ee,
        { enabled: true, maxBytes: 1048576 },
      )
    );
    await new ToDeviceOperations(a.store, a.tenant, a.fp, a.node).export(
      'alice',
    );
    const receiverDb = await b.store.tenant(server);
    await until(
      async () =>
        (await receiverDb.query(
          "SELECT 1 FROM to_device_inbox WHERE device_id='TABLET'",
        )).length === 1,
      f.errors,
    );
    const room = await openRoom(a.store, roomId);
    const clear = 'offline conversation';
    await until(
      async () => !!await lookupToken(b.tenant, access).catch(() => null),
      f.errors,
    );
    const sent = await loseReply(access, {
      algorithm: 'm.megolm.v1.aes-sha2',
      session_id: group.session_id(),
      ciphertext: group.encrypt(clear),
    }, async (content) => {
      const result = await sendLocal(room, {
        sender: user,
        type: 'm.room.encrypted',
        content,
      }, a.node.signer());
      assert(await exportRoomReplica(a.store, room, server, 'home', a.id));
      await until(
        async () =>
          await Promise.all(
            [b, c].map(async (e) =>
              (await e.store.rooms()).includes(roomId) &&
              !!await (await openRoom(e.store, roomId)).tx((tx) =>
                tx.events.get(result.eventId)
              )
            ),
          ).then((found) => found.every(Boolean)),
        f.errors,
      );
      await a.kill();
      return result;
    });
    const event = async (store: typeof a.store) =>
      (await store.rooms()).includes(roomId)
        ? await (await openRoom(store, roomId)).tx((tx) =>
          tx.events.get(sent.eventId)
        )
        : undefined;
    assertEquals((await lookupToken(b.tenant, access))?.device_id, 'PHONE');
    await syncAt(b, access, initial);
    const page = await b.tenant.tx((tx) =>
      tx.toDevice.deliverSliding(tablet, 'new', 100, config().e2ee)
    );
    assertEquals(page.events.length, 1);
    const key = page.events[0].content as typeof encrypted;
    const cipher = key.ciphertext[curve];
    inbound.create_inbound_from(bob, key.sender_key, cipher.body);
    const message = JSON.parse(inbound.decrypt(cipher.type, cipher.body));
    assertEquals(message.roomId, roomId);
    received.create(message.key);
    const pdu = JSON.parse((await event(b.store))!.pdu);
    assertEquals(received.decrypt(pdu.content.ciphertext).plaintext, clear);
    const reverse = await exportRoomReplica(
      b.store,
      await openRoom(b.store, roomId),
      server,
      'home',
      b.id,
    );
    assert(reverse);
    assertEquals(peerOperation(reverse, f.roster.peers[1], server), null);
    const home = await f.open('home');
    try {
      const db = await home.server(), tenant = await openTenant(home, server);
      const hp = new Pairings(db, tenant.signer(), tenant.publicB64, f.homePin);
      const journal = new Journal(db, LINK_SUPPORTED);
      const restarted = await f.open(a.node.node);
      const stream = {
        source: a.node.node,
        incarnation: a.node.incarnation,
        stream: 'room:' + roomId,
      };
      try {
        const recovered = await new Journal(
          await restarted.server(),
          LINK_SUPPORTED,
        ).page('home', 'out', stream, 0, limits);
        assertEquals(recovered.records.length, 1);
        await journal.receive(a.node.node, recovered.records);
      } finally {
        await restarted.close();
      }
      const keys = fakeKeyResolver(...f.keys);
      assert(
        await new RoomReplicas(home, hp, server, keys).apply(
          journal,
          stream,
          a.id,
        ),
      );
      for (const e of [b, c]) {
        const viaHome = await exportRoomReplica(
          home,
          await openRoom(home, roomId),
          server,
          e.node.node,
          e.id,
          2,
        );
        assert(viaHome);
        await e.journal.receive('home', [viaHome]);
        assert(
          await new RoomReplicas(e.store, e.fp, server, keys).apply(
            e.journal,
            viaHome,
          ),
        );
        assertEquals(
          object(JSON.parse((await event(e.store))!.pdu)).content,
          pdu.content,
        );
      }
      assertEquals(JSON.parse((await event(home))!.pdu).content, pdu.content);
    } finally {
      await home.close();
    }
  } finally {
    for (const item of [received, group, inbound, outbound, bob, alice]) {
      item.free();
    }
    await f.close();
  }
});
