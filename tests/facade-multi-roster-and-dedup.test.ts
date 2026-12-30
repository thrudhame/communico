import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { canonicalJson } from '#engine/canonical.ts';
import { ConfigError, loadConfig, setConfigForTests } from '#engine/config.ts';
import {
  homeVerificationKeys,
  isPureAdditiveStaging,
  publishedKeyDocument,
  publishKeyDocument,
  publishPeerRoster,
  type Roster,
  savedPeerRoster,
  verifyPeerRoster,
} from '#engine/facade/control.ts';
import { HomeIngress } from '#engine/facade/drain.ts';
import { initializeNode, type NodeIdentity } from '#engine/facade/identity.ts';
import {
  isRoomReplicatedForAnyReadyNode,
  waitForRoomReplicaReady,
} from '#engine/facade/invite-readiness.ts';
import { appendRecord, Journal } from '#engine/facade/journal.ts';
import {
  ingressOperation,
  verifyIngressRequest,
} from '#engine/facade/mailbox.ts';
import {
  homePeerRoster,
  type PairingBundle,
  Pairings,
} from '#engine/facade/pairing.ts';
import {
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  MAX_FACADE_NODES,
  type Stream,
} from '#engine/facade/protocol.ts';
import { keyStore, signWithSigner } from '#engine/federation/keys.ts';
import { captureRequestEvidence } from '#engine/federation/request-evidence.ts';
import { requestCanonical } from '#engine/federation/request-signature.ts';
import type { TransactionDeps } from '#engine/federation/transactions.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { UpstreamError } from '#engine/net/upstream-error.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { VerificationUnavailable } from '#engine/facade/signing-authority.ts';
import { signJson } from '#engine/signing-primitives.js';
import type { Database } from '#engine/store/db.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { directOnly, makeDoc } from './federation/doc-helper.ts';
import {
  fakeFetcher,
  fakeKeyResolver,
  makeRemoteServer,
} from './fixtures/remote.ts';

const homePin = 'a'.repeat(64);
const facadePin = 'b'.repeat(64);
const server = 'logical.test';

type Peer = {
  store: Store;
  db: Database;
  node: NodeIdentity;
  pairings: Pairings;
  bundle: PairingBundle | null;
};

async function cluster(nodes: readonly string[]) {
  const dir = await Deno.makeTempDir({ prefix: 'facade-multi-roster-' });
  const open = (name: string) =>
    openStore({
      dir: dir + '/' + name,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  const home = await open('home');
  const tenant = await openTenant(home, server, { create: true });
  const db = await home.server();
  const hp = new Pairings(db, tenant.signer(), tenant.publicB64, homePin);
  const peers: Peer[] = [];
  for (const node of nodes) {
    const store = await open(node);
    const db = await store.server();
    const identity = await initializeNode(db, server, node);
    peers.push({
      store,
      db,
      node: identity,
      pairings: new Pairings(
        db,
        identity.signer(),
        identity.publicKey,
        facadePin,
        identity,
      ),
      bundle: null,
    });
  }
  async function enroll(peer: Peer) {
    const bundle = await hp.create({
      node: peer.node.node,
      url: 'https://' + peer.node.node + '.test',
      facadePin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await peer.pairings.accept(bundle);
    const grant = await hp.grant(
      bundle.id,
      await peer.pairings.challenge(bundle.id, bundle.secret, homePin),
    );
    await hp.confirm(
      bundle.id,
      await peer.pairings.complete(bundle.id, grant, homePin),
    );
    peer.bundle = bundle;
    return bundle;
  }
  return {
    home,
    tenant,
    db,
    hp,
    peers,
    enroll,
    create(node: string) {
      return hp.create({
        node,
        url: 'https://' + node + '.test',
        facadePin,
        expires: Date.now() + 60000,
        required: [...LINK_CAPABILITIES],
      });
    },
    async close() {
      for (const peer of peers) await peer.store.close();
      await home.close();
      await Deno.remove(dir, { recursive: true });
      setConfigForTests({});
    },
  };
}

type Cluster = Awaited<ReturnType<typeof cluster>>;

Deno.test('configuration admits five facades and rejects a sixth', () => {
  const load = (count: number) =>
    loadConfig({
      defaultsPath: 'defaults/communico.toml',
      configPath: null,
      env: {
        COMMUNICO_FACADE_NODES: Array.from(
          { length: count },
          (_, index) => 'edge_' + index,
        ).join(','),
      },
    }).config;
  assertEquals(load(MAX_FACADE_NODES).facade.nodes.length, MAX_FACADE_NODES);
  assertThrows(
    () => load(MAX_FACADE_NODES + 1),
    ConfigError,
    `config: facade.nodes: at most ${MAX_FACADE_NODES} facades are supported`,
  );
});

Deno.test('Home pairing caps distinct active slots and permits signed replacement', async () => {
  const c = await cluster([]);
  try {
    for (let index = 0; index < MAX_FACADE_NODES; index++) {
      await c.create('edge_' + index);
    }
    const limited = await assertRejects(
      () => c.create('edge_overflow'),
      LinkError,
      `at most ${MAX_FACADE_NODES} active facades are supported`,
    );
    assertEquals(limited.code, 'LINK_LIMIT_EXCEEDED');
    assertEquals(limited.status, 400);

    const revoked = await c.hp.revoke(
      (await c.hp.status()).find((pair) => pair.node === 'edge_2')!.id,
      25,
    );
    assert(revoked.signature.length > 0);
    const replacement = await c.create('edge_2');
    assertEquals(replacement.node, 'edge_2');
    await assertRejects(
      () => c.create('edge_overflow'),
      LinkError,
      'at most 5',
    );
  } finally {
    await c.close();
  }
});

Deno.test('signed peer roster is deterministic, persistent and tamper-evident', async () => {
  const c = await cluster(['edge_b', 'edge_a']);
  try {
    for (const peer of c.peers) await c.enroll(peer);
    const roster = await homePeerRoster(c.db, server);
    assertEquals(roster.peers.map((peer) => peer.node), ['edge_a', 'edge_b']);
    assertEquals(roster.homeKeyId, c.tenant.keyId);
    const signed = await publishPeerRoster(c.db, c.tenant.signer(), 1234);
    assertEquals(await savedPeerRoster(c.db), signed);
    assertEquals(
      await verifyPeerRoster(
        signed,
        server,
        c.tenant.keyId,
        c.tenant.publicB64,
      ),
      roster,
    );
    const [held] = await c.db.query(
      'SELECT revision,updated_ms FROM facade_peer_roster',
    );
    assertEquals(held, { revision: roster.revision, updated_ms: 1234 });

    const tampered = { ...signed, peers: [...signed.peers].reverse() };
    await assertRejects(
      () =>
        verifyPeerRoster(tampered, server, c.tenant.keyId, c.tenant.publicB64),
      LinkError,
      'invalid peer roster signature',
    );
    await assertRejects(
      () =>
        verifyPeerRoster(
          signed,
          'other.test',
          c.tenant.keyId,
          c.tenant.publicB64,
        ),
      LinkError,
      'identity differs',
    );
    const oversized = {
      ...signed,
      peers: Array.from({ length: MAX_FACADE_NODES + 1 }, (_, index) => ({
        ...signed.peers[0],
        node: 'edge_' + index,
        pairing: 'pairing_' + index,
      })),
      signatures: {},
    };
    await signWithSigner(
      oversized as unknown as Record<string, unknown>,
      c.tenant.signer(),
    );
    await assertRejects(
      () =>
        verifyPeerRoster(
          oversized,
          server,
          c.tenant.keyId,
          c.tenant.publicB64,
        ),
      LinkError,
      'too many facade peers',
    );

    await c.hp.revoke(c.peers[1].bundle!.id, 50);
    const reduced = await publishPeerRoster(c.db, c.tenant.signer(), 1235);
    assert(reduced.revision > signed.revision);
    assertEquals(reduced.peers.map((peer) => peer.node), ['edge_b']);
    assertEquals(await savedPeerRoster(c.db), reduced);
  } finally {
    await c.close();
  }
});

Deno.test('pure additive staging rejects removals and every retirement change', () => {
  const published: Roster = {
    server,
    revision: 1,
    keys: [
      { keyId: 'ed25519:home', publicKey: 'home', retiredAt: null },
      { keyId: 'ed25519:a', publicKey: 'a', retiredAt: 10 },
    ],
  };
  const target: Roster = {
    ...published,
    revision: 2,
    keys: [
      ...published.keys,
      { keyId: 'ed25519:b', publicKey: 'b', retiredAt: null },
    ],
  };
  assertEquals(isPureAdditiveStaging(published, target), true);
  assertEquals(
    isPureAdditiveStaging(published, { ...target, revision: 1 }),
    false,
  );
  assertEquals(
    isPureAdditiveStaging(published, { ...target, server: 'other.test' }),
    false,
  );
  assertEquals(
    isPureAdditiveStaging(published, { ...target, keys: [target.keys[0]] }),
    false,
  );
  assertEquals(
    isPureAdditiveStaging(published, {
      ...target,
      keys: target.keys.map((key, index) =>
        index === 0 ? { ...key, publicKey: 'changed' } : key
      ),
    }),
    false,
  );
  assertEquals(
    isPureAdditiveStaging(published, {
      ...target,
      keys: target.keys.map((key, index) =>
        index === 0 ? { ...key, retiredAt: 20 } : key
      ),
    }),
    false,
  );
  assertEquals(
    isPureAdditiveStaging(published, {
      ...target,
      keys: target.keys.map((key, index) =>
        index === 1 ? { ...key, retiredAt: 11 } : key
      ),
    }),
    false,
  );
  assertEquals(
    isPureAdditiveStaging(published, {
      ...target,
      keys: target.keys.map((key, index) =>
        index === 2 ? { ...key, retiredAt: 20 } : key
      ),
    }),
    false,
  );
});

Deno.test('staged key publication serves and verifies the held roster but refuses revocation', async () => {
  const c = await cluster(['edge_a', 'edge_b']);
  try {
    const [first, pending] = c.peers;
    await c.enroll(first);
    const collect = async (
      keyId: string,
      doc: Parameters<typeof signWithSigner>[0] & {
        signatures: Record<string, Record<string, string>>;
      },
    ) => {
      const peer = c.peers.find((candidate) => candidate.node.keyId === keyId);
      assert(peer);
      await signWithSigner(doc, peer.node.signer());
      return doc.signatures[server][keyId];
    };
    const complete = await publishKeyDocument(
      c.db,
      c.tenant.signer(),
      c.tenant.publicB64,
      collect,
    );
    assertEquals(
      Object.keys(complete.verify_keys).sort(),
      [
        first.node.keyId,
        c.tenant.keyId,
      ].sort(),
    );

    const bundle = await c.create(pending.node.node);
    await pending.pairings.accept(bundle);
    await c.hp.grant(
      bundle.id,
      await pending.pairings.challenge(bundle.id, bundle.secret, homePin),
    );
    assertEquals(
      await publishedKeyDocument(c.db, c.tenant.signer(), c.tenant.publicB64),
      complete,
    );
    const keys = homeVerificationKeys(
      c.db,
      c.tenant.signer(),
      c.tenant.publicB64,
    );
    await keys.getVerifyKey(server, c.tenant.keyId, 0, 'event');
    await keys.getVerifyKey(server, first.node.keyId, 0, 'event');
    await assertRejects(
      () => keys.getVerifyKey(server, pending.node.keyId, 0, 'event'),
      UpstreamError,
      'local key unavailable',
    );
    const held = await publishedKeyDocument(
      c.db,
      c.tenant.signer(),
      c.tenant.publicB64,
    );
    assert(held);
    assertEquals(held.verify_keys[pending.node.keyId], undefined);

    await c.hp.revoke(first.bundle!.id, 100);
    await assertRejects(
      () => publishedKeyDocument(c.db, c.tenant.signer(), c.tenant.publicB64),
      MatrixError,
      'co-signed key document not ready',
    );
    await assertRejects(
      () =>
        homeVerificationKeys(c.db, c.tenant.signer(), c.tenant.publicB64)
          .getVerifyKey(server, first.node.keyId, 0, 'event'),
      VerificationUnavailable,
      'key roster not ready',
    );
  } finally {
    await c.close();
  }
});

Deno.test('revokeMany retires two facades in one revision and replays exactly', async () => {
  const c = await cluster(['edge_a', 'edge_b']);
  try {
    for (const peer of c.peers) await c.enroll(peer);
    const [before] = await c.db.query(
      'SELECT revision FROM facade_control WHERE singleton=1',
    );
    const revocations = await c.hp.revokeMany(
      c.peers.map((peer) => peer.bundle!.id),
      500,
    );
    const [after] = await c.db.query(
      'SELECT revision FROM facade_control WHERE singleton=1',
    );
    assertEquals(Number(after.revision), Number(before.revision) + 1);
    assertEquals(
      revocations.map((revocation) => revocation.body.revision),
      [Number(after.revision), Number(after.revision)],
    );
    const rows = await c.db.query(
      'SELECT node,state,revision,retired_ms,retirement_kind FROM facade_pairings ORDER BY node',
    );
    assertEquals(rows, [
      {
        node: 'edge_a',
        state: 'revoked',
        revision: Number(after.revision),
        retired_ms: 500,
        retirement_kind: 'ordinary',
      },
      {
        node: 'edge_b',
        state: 'revoked',
        revision: Number(after.revision),
        retired_ms: 500,
        retirement_kind: 'ordinary',
      },
    ]);
    assertEquals(
      await c.hp.revokeMany(c.peers.map((peer) => peer.bundle!.id), 900),
      revocations,
    );
    assertEquals(
      await c.db.query('SELECT revision FROM facade_control WHERE singleton=1'),
      [after],
    );
  } finally {
    await c.close();
  }
});

async function evidence(
  c: Cluster,
  remote: Awaited<ReturnType<typeof makeRemoteServer>>,
  doc: Awaited<ReturnType<typeof makeDoc>>,
  txnId: string,
  value: string,
) {
  const req = {
    method: 'PUT',
    uri: '/_matrix/federation/v1/send/' + encodeURIComponent(txnId) +
      '?original=yes',
    authorization: '',
    body: new TextEncoder().encode(JSON.stringify(
      {
        origin: remote.name,
        origin_server_ts: 1,
        pdus: [],
        edus: [{ edu_type: 'm.test', content: { value } }],
      },
      null,
      1,
    )),
  };
  const signed = JSON.parse(requestCanonical(server, req, remote.name));
  await signJson(signed, remote.name, remote.keyId, remote.kp.privateKey);
  req.authorization =
    `X-Matrix origin="${remote.name}",destination="${server}",key="${remote.keyId}",sig="${
      signed.signatures[remote.name][remote.keyId]
    }"`;
  const keys = keyStore(c.peers[0].db, { deps: directOnly(doc) });
  const publicKey = await keys.getVerifyKey(
    remote.name,
    remote.keyId,
    Date.now(),
    'request',
  );
  return await captureRequestEvidence(keys, server, req, {
    origin: remote.name,
    keyId: remote.keyId,
    publicKey,
  });
}

async function ingressRecord(
  peer: Peer,
  origin: string,
  txnId: string,
  proof: unknown,
  version: 1 | 2,
) {
  return await peer.db.tx((conn) =>
    appendRecord(conn, 'home', {
      source: peer.node.node,
      incarnation: peer.node.incarnation,
      stream: 'ingress:' + origin,
      type: 'ingress',
      version,
      operationId: ingressOperation(origin, txnId),
      payload: {
        kind: 'ingress',
        txnId,
        evidence: proof,
        rooms: [],
        edus: [],
        ...(version === 1 ? {} : { phase: 'f2' }),
      },
    })
  );
}

function ingressStream(peer: Peer, origin: string): Stream {
  return {
    source: peer.node.node,
    incarnation: peer.node.incarnation,
    stream: 'ingress:' + origin,
  };
}

Deno.test('concurrent cross-facade ingress dedups across phases and retains both observations', async () => {
  const c = await cluster(['edge_a', 'edge_b']);
  const remote = await makeRemoteServer('remote.test');
  const doc = await makeDoc(remote);
  const txnId = 'shared-transaction';
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  let secondStarted = false;
  try {
    for (const peer of c.peers) await c.enroll(peer);
    const proof = await evidence(c, remote, doc, txnId, 'same');
    const records = await Promise.all(
      c.peers.map((peer, index) =>
        ingressRecord(peer, remote.name, txnId, proof, index === 0 ? 1 : 2)
      ),
    );
    const journal = new Journal(c.db, LINK_SUPPORTED);
    for (const [index, record] of records.entries()) {
      await journal.receive(c.peers[index].node.node, [record]);
    }
    const secondDb: Database = {
      ...c.db,
      tx: (fn, options) => {
        secondStarted = true;
        return c.db.tx(fn, options);
      },
    };
    const drain = (peer: Peer, db = c.db) =>
      new HomeIngress(db, {
        peer: peer.node.node,
        pairing: peer.bundle!.id,
        pairings: c.hp,
        transaction: {
          self: server,
          store: c.home,
          keys: fakeKeyResolver(remote),
          fetcher: fakeFetcher({}).fetcher,
          edus: {
            dispatch: async () => {
              calls++;
              entered.resolve();
              await gate.promise;
              await c.db.execute(
                'INSERT INTO facade_ingress_children(origin,txn_id,kind,child_key,result_json) VALUES(?,?,?,?,?)',
                [
                  remote.name,
                  txnId,
                  'edu',
                  '0',
                  canonicalJson({
                    index: 0,
                    kind: 'processed',
                    type: 'm.test',
                  }),
                ],
              );
            },
          },
        },
      });
    const first = drain(c.peers[0]).apply(
      journal,
      ingressStream(c.peers[0], remote.name),
    );
    await entered.promise;
    const second = drain(c.peers[1], secondDb).apply(
      journal,
      ingressStream(c.peers[1], remote.name),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(secondStarted, false);
    gate.resolve();
    assertEquals(await Promise.all([first, second]), [true, true]);
    assertEquals(secondStarted, true);
    assertEquals(calls, 1);

    const peers = await c.db.query(
      'SELECT peer,pairing,ingress_phase FROM facade_ingress_peers ORDER BY peer',
    );
    assertEquals(peers, [
      {
        peer: 'edge_a',
        pairing: c.peers[0].bundle!.id,
        ingress_phase: 'f1',
      },
      {
        peer: 'edge_b',
        pairing: c.peers[1].bundle!.id,
        ingress_phase: 'f2',
      },
    ]);
    const [held] = await c.db.query(
      'SELECT source,ingress_phase,response_json FROM facade_ingress',
    );
    assertEquals(held.source, 'edge_a');
    assertEquals(held.ingress_phase, 'f1');
    assertEquals(JSON.parse(String(held.response_json)), {
      kind: 'ingress',
      origin: remote.name,
      txnId,
      rooms: [],
      edus: [{ index: 0, kind: 'processed', type: 'm.test' }],
    });
    assertEquals(
      (await c.db.query('SELECT * FROM facade_ingress_children')).length,
      1,
    );
  } finally {
    gate.resolve();
    await c.close();
  }
});

Deno.test('HomeIngress rejoins the shared flight map after an idle drain', async () => {
  const c = await cluster(['edge_a', 'edge_b']);
  const remote = await makeRemoteServer('remote.test');
  const doc = await makeDoc(remote);
  const txnId = 'registry-race-transaction';
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  let secondStarted = false;
  let first: Promise<boolean> | undefined;
  let second: Promise<boolean> | undefined;
  try {
    for (const peer of c.peers) await c.enroll(peer);
    const transaction: TransactionDeps = {
      self: server,
      store: c.home,
      keys: fakeKeyResolver(remote),
      fetcher: fakeFetcher({}).fetcher,
      edus: {
        dispatch: async (_origin, raw) => {
          const edu = raw as { content?: { value?: string } };
          if (edu.content?.value !== 'shared') return;
          calls++;
          active++;
          maxActive = Math.max(maxActive, active);
          entered.resolve();
          try {
            await gate.promise;
          } finally {
            active--;
          }
        },
      },
    };
    const firstIngress = new HomeIngress(c.db, {
      peer: c.peers[0].node.node,
      pairing: c.peers[0].bundle!.id,
      pairings: c.hp,
      transaction,
    });
    const journal = new Journal(c.db, LINK_SUPPORTED);
    const warmupTxnId = 'registry-warmup-transaction';
    const warmup = await ingressRecord(
      c.peers[0],
      remote.name,
      warmupTxnId,
      await evidence(c, remote, doc, warmupTxnId, 'warmup'),
      1,
    );
    await journal.receive(c.peers[0].node.node, [warmup]);
    assertEquals(
      await firstIngress.apply(
        journal,
        ingressStream(c.peers[0], remote.name),
      ),
      true,
    );

    // The first ingress finished and removed the registry entry. Constructing
    // its sibling now must not detach either ingress from later shared drains.
    const secondDb: Database = {
      ...c.db,
      tx: (fn, options) => {
        secondStarted = true;
        return c.db.tx(fn, options);
      },
    };
    const secondIngress = new HomeIngress(secondDb, {
      peer: c.peers[1].node.node,
      pairing: c.peers[1].bundle!.id,
      pairings: c.hp,
      transaction,
    });
    const proof = await evidence(c, remote, doc, txnId, 'shared');
    const records = await Promise.all(
      c.peers.map((peer, index) =>
        ingressRecord(peer, remote.name, txnId, proof, index === 0 ? 1 : 2)
      ),
    );
    for (const [index, record] of records.entries()) {
      await journal.receive(c.peers[index].node.node, [record]);
    }

    first = firstIngress.apply(
      journal,
      ingressStream(c.peers[0], remote.name),
    );
    await entered.promise;
    second = secondIngress.apply(
      journal,
      ingressStream(c.peers[1], remote.name),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(secondStarted, false);
    gate.resolve();
    assertEquals(await Promise.all([first, second]), [true, true]);
    assertEquals(secondStarted, true);
    assertEquals(calls, 1);
    assertEquals(maxActive, 1);
    assertEquals(
      await c.db.query(
        'SELECT peer FROM facade_ingress_peers WHERE txn_id=? ORDER BY peer',
        [txnId],
      ),
      [{ peer: 'edge_a' }, { peer: 'edge_b' }],
    );
    assertEquals(
      (await c.db.query(
        'SELECT 1 FROM facade_ingress_children WHERE txn_id=?',
        [txnId],
      )).length,
      1,
    );
  } finally {
    gate.resolve();
    await Promise.allSettled([first, second]);
    await c.close();
  }
});

Deno.test('cross-facade ingress still rejects a changed signed payload', async () => {
  const c = await cluster(['edge_a', 'edge_b']);
  const remote = await makeRemoteServer('remote.test');
  const doc = await makeDoc(remote);
  const txnId = 'changed-transaction';
  try {
    for (const peer of c.peers) await c.enroll(peer);
    const original = await evidence(c, remote, doc, txnId, 'original');
    const changed = await evidence(c, remote, doc, txnId, 'changed');
    const first = await ingressRecord(
      c.peers[0],
      remote.name,
      txnId,
      original,
      1,
    );
    const second = await ingressRecord(
      c.peers[1],
      remote.name,
      txnId,
      changed,
      2,
    );
    const journal = new Journal(c.db, LINK_SUPPORTED);
    await journal.receive(c.peers[0].node.node, [first]);
    await journal.receive(c.peers[1].node.node, [second]);
    const drain = (peer: Peer) =>
      new HomeIngress(c.db, {
        peer: peer.node.node,
        pairing: peer.bundle!.id,
        pairings: c.hp,
        transaction: {
          self: server,
          store: c.home,
          keys: fakeKeyResolver(remote),
          fetcher: fakeFetcher({}).fetcher,
          edus: { dispatch: () => Promise.resolve() },
        },
      });
    assertEquals(
      await drain(c.peers[0]).apply(
        journal,
        ingressStream(c.peers[0], remote.name),
      ),
      true,
    );
    await assertRejects(
      () =>
        drain(c.peers[1]).apply(
          journal,
          ingressStream(c.peers[1], remote.name),
        ),
      LinkError,
      'changed original ingress request',
    );
    // The rejected sibling's observation rolls back with its divergence error;
    // the successfully drained first facade remains recorded.
    assertEquals(
      (await c.db.query('SELECT * FROM facade_ingress_peers')).length,
      1,
    );
  } finally {
    await c.close();
  }
});

Deno.test('same-peer ingress phase tampering remains divergent', async () => {
  const c = await cluster(['edge_a']);
  const remote = await makeRemoteServer('remote.test');
  const doc = await makeDoc(remote);
  const txnId = 'phase-transaction';
  try {
    const [peer] = c.peers;
    await c.enroll(peer);
    const proof = await evidence(c, remote, doc, txnId, 'same');
    const verified = await verifyIngressRequest(txnId, proof, server);
    const encoded = canonicalJson(verified.evidence);
    const [binding] = await c.db.query(
      'SELECT revision FROM facade_pairings WHERE id=?',
      [peer.bundle!.id],
    );
    await c.db.execute(
      'INSERT INTO facade_ingress(origin,txn_id,input_hash,evidence_json,bytes,pairing,revision,source,incarnation,ingress_phase) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [
        remote.name,
        txnId,
        verified.inputHash,
        encoded,
        new TextEncoder().encode(encoded).length,
        peer.bundle!.id,
        binding.revision,
        peer.node.node,
        peer.node.incarnation,
        'f1',
      ],
    );
    const record = await ingressRecord(peer, remote.name, txnId, proof, 2);
    const journal = new Journal(c.db, LINK_SUPPORTED);
    await journal.receive(peer.node.node, [record]);
    const drain = new HomeIngress(c.db, {
      peer: peer.node.node,
      pairing: peer.bundle!.id,
      pairings: c.hp,
      transaction: {
        self: server,
        store: c.home,
        keys: fakeKeyResolver(remote),
        fetcher: fakeFetcher({}).fetcher,
        edus: { dispatch: () => Promise.resolve() },
      },
    });
    await assertRejects(
      () => drain.apply(journal, ingressStream(peer, remote.name)),
      LinkError,
      'changed original ingress request',
    );
  } finally {
    await c.close();
  }
});

Deno.test('multi-facade invite readiness ignores an offline sibling only when a peer is ready', async () => {
  const c = await cluster([]);
  const roomId = '!invite:logical.test';
  try {
    await c.db.execute(
      "INSERT INTO facade_pairings(id,side,node,state,context_json) VALUES('pair-a','home','edge_a','paired','{}'),('pair-b','home','edge_b','paired','{}')",
    );
    for (const scope of ['directory', 'room:' + roomId]) {
      await c.db.execute(
        "INSERT INTO facade_streams(peer,direction,source,incarnation,stream,received,received_hash,applied,applied_hash) VALUES('edge_a','out','home','pair-a',?,1,'',1,'')",
        [scope],
      );
      await c.db.execute(
        "INSERT INTO facade_export_acks(peer,source,incarnation,stream,received,received_hash,applied,applied_hash) VALUES('edge_a','home','pair-a',?,1,'',1,'')",
        [scope],
      );
    }
    setConfigForTests({
      server: { name: server, role: 'home' },
      facade: { nodes: ['edge_a', 'edge_b'] },
    });
    assertEquals(
      await waitForRoomReplicaReady(c.home, c.db, roomId, {
        timeoutMs: 5000,
        pollMs: 1,
      }),
      true,
    );

    setConfigForTests({
      server: { name: server, role: 'home' },
      facade: { nodes: ['edge_a'] },
    });
    await c.db.execute(
      'DELETE FROM facade_export_acks WHERE stream=?',
      ['room:' + roomId],
    );
    assertEquals(
      await waitForRoomReplicaReady(c.home, c.db, roomId, {
        timeoutMs: 5,
        pollMs: 1,
      }),
      false,
    );

    setConfigForTests({
      server: { name: server, role: 'home' },
      facade: { nodes: ['edge_a', 'edge_b'] },
    });
    await c.db.execute('DELETE FROM facade_export_acks');
    assertEquals(
      await waitForRoomReplicaReady(c.home, c.db, roomId, {
        timeoutMs: 5,
        pollMs: 1,
      }),
      false,
    );

    const streams = [
      {
        peer: 'edge_a',
        direction: 'out',
        scope: 'directory',
        ready: true,
        applied: { sequence: 1 },
      },
      {
        peer: 'edge_a',
        direction: 'out',
        scope: 'room:' + roomId,
        ready: true,
        applied: { sequence: 1 },
      },
    ];
    assertEquals(
      isRoomReplicatedForAnyReadyNode(
        { streams },
        ['edge_a', 'edge_b'],
        roomId,
      ),
      true,
    );
  } finally {
    await c.close();
  }
});
