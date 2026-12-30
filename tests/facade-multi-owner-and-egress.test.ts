import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { canonicalJson } from '#engine/canonical.ts';
import { EgressOwner } from '#engine/facade/egress.ts';
import { HomeEgress } from '#engine/facade/home-egress.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import {
  exportOwnerControl,
  type OwnerControl,
  OwnerControls,
} from '#engine/facade/ownership.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import {
  canonicalOperationId,
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  OWNER_MULTI_CAPABILITY,
} from '#engine/facade/protocol.ts';
import type { RegisterOperation } from '#engine/facade/registers.ts';
import { openStore } from '#engine/store/index.ts';
import type { Database } from '#engine/store/db.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { requireTenantDomainSource } from '#engine/tenant/domain-source.ts';
import {
  allocateDeviceWire,
  installDeviceStreamFloor,
} from '#engine/tenant/device-stream.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { freezeBatch, frozenBatch } from '#engine/server/delivery.ts';
import {
  activateTenantAuthority,
  type AuthorityFact,
  type AuthorityIdentity,
  registryDevice,
  tenantAuthorityPeers,
  tenantAuthoritySources,
} from '#engine/tenant/session-authority.ts';

const SERVER = 'logical.test';
const LIMITS = { maxItems: 100, maxBytes: 1_000_000 };

function settings(dir: string) {
  return {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
}

type FixtureEdge = {
  name: string;
  store: Awaited<ReturnType<typeof openStore>>;
  node: Awaited<ReturnType<typeof initializeNode>>;
  fp: Pairings;
  bundle: Awaited<ReturnType<Pairings['create']>>;
  tenant: Database;
  journal: Journal;
  owners: OwnerControls;
};

type FixtureContext = {
  home: Awaited<ReturnType<typeof openStore>>;
  tenant: Awaited<ReturnType<typeof openTenant>>;
  hp: Pairings;
  hj: Journal;
  edges: FixtureEdge[];
};

async function multiFixture(
  count: number,
  afterEdge?: (context: FixtureContext) => Promise<void>,
  deferFirstConfirmation = false,
) {
  const dir = await Deno.makeTempDir({ prefix: 'facade-multi-owner-' });
  let deferredConfirmation: (() => Promise<void>) | undefined;
  const open = (name: string) =>
    openStore(settings(dir + '/' + name), {
      schemas: { server: serverSchema, tenant: tenantSchema },
    });
  const home = await open('home');
  const homeTenant = await openTenant(home, SERVER, { create: true });
  const hp = new Pairings(
    await home.server(),
    homeTenant.signer(),
    homeTenant.publicB64,
    'a'.repeat(64),
  );
  const hj = new Journal(await home.server(), LINK_SUPPORTED);
  const edges: FixtureEdge[] = [];
  for (let index = 0; index < count; index++) {
    const name = 'edge_' + String.fromCharCode(97 + index);
    const store = await open(name);
    const node = await initializeNode(await store.server(), SERVER, name);
    const pin = String.fromCharCode(98 + index).repeat(64);
    const fp = new Pairings(
      await store.server(),
      node.signer(),
      node.publicKey,
      pin,
      node,
    );
    const bundle = await hp.create({
      node: name,
      url: `https://${name}.test`,
      facadePin: pin,
      expires: Date.now() + 60_000,
      required: [...LINK_CAPABILITIES],
    });
    await fp.accept(bundle);
    const grant = await hp.grant(
      bundle.id,
      await fp.challenge(bundle.id, bundle.secret, 'a'.repeat(64)),
    );
    const receipt = await fp.complete(bundle.id, grant, 'a'.repeat(64));
    if (deferFirstConfirmation && index === 0) {
      deferredConfirmation = () => hp.confirm(bundle.id, receipt);
    } else {
      await hp.confirm(bundle.id, receipt);
    }
    await enrolledTenant(store, fp, SERVER, name);
    const tenant = await store.tenant(SERVER);
    const journal = new Journal(await store.server(), LINK_SUPPORTED);
    edges.push({
      name,
      store,
      node,
      fp,
      bundle,
      tenant,
      journal,
      owners: new OwnerControls(
        await store.server(),
        tenant,
        fp,
        node,
      ),
    });
    await afterEdge?.({ home, tenant: homeTenant, hp, hj, edges });
  }
  return {
    dir,
    home,
    tenant: homeTenant,
    hp,
    hj,
    edges,
    async confirmDeferred() {
      await deferredConfirmation?.();
      deferredConfirmation = undefined;
    },
    async close() {
      await Promise.all(edges.map((edge) => edge.store.close()));
      await home.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

function ownerBody(record: Awaited<ReturnType<typeof exportOwnerControl>>) {
  return (record.payload as { body: OwnerControl }).body;
}

Deno.test('OwnerControl v3 assigns collision-free wire lanes to Home and three facades', async () => {
  const f = await multiFixture(3, async ({ home, tenant, hp, edges }) => {
    if (edges.length !== 1) return;
    const edge = edges[0];
    const initial = await exportOwnerControl(home, tenant, hp, edge.bundle.id);
    assertEquals(initial.version, 1);
    await edge.journal.receive('home', [initial]);
    assert(await edge.owners.apply(edge.journal, initial));
  });
  try {
    const records = [];
    for (const edge of f.edges) {
      const record = await exportOwnerControl(
        f.home,
        f.tenant,
        f.hp,
        edge.bundle.id,
      );
      records.push(record);
      assertEquals(record.version, 3);
      const body = (record.payload as { body: OwnerControl }).body;
      assertEquals(body.required, [OWNER_MULTI_CAPABILITY]);
      assertEquals(body.nodes.length, 4);
      assertEquals(body.nodes[0].node, 'home');
      assertEquals(new Set(body.nodes.map((node) => node.node)).size, 4);
    }
    assertEquals(
      (records[0].payload as { body: OwnerControl }).body.revision,
      2,
    );

    for (let index = 0; index < f.edges.length; index++) {
      const edge = f.edges[index];
      await edge.journal.receive('home', [records[index]]);
      assert(await edge.owners.apply(edge.journal, records[index]));
    }

    const homeDb = await f.home.tenant(SERVER);
    const ranges = await homeDb.tx((conn) =>
      conn.query(
        'SELECT source,first_id,last_id FROM device_wire_ranges ORDER BY source',
      )
    );
    assertEquals(ranges.map((row) => row.source), ['edge_b', 'edge_c']);
    for (const range of ranges) {
      assertEquals(Number(range.last_id) - Number(range.first_id) + 2, 2 ** 32);
    }
    for (let left = 0; left < ranges.length; left++) {
      for (let right = left + 1; right < ranges.length; right++) {
        assert(
          Number(ranges[left].last_id) < Number(ranges[right].first_id) ||
            Number(ranges[right].last_id) < Number(ranges[left].first_id),
          'reserved ranges must not overlap',
        );
      }
    }

    const streams = new Map<string, number[]>();
    for (
      const [name, db] of [
        ['home', homeDb],
        ...f.edges.map((edge) => [edge.name, edge.tenant] as const),
      ] as const
    ) {
      const ids = await db.tx(async (conn) => {
        if (name !== 'home') await installDeviceStreamFloor(conn, 'alice', 0);
        const allocated: number[] = [];
        let previous = 0;
        for (let index = 0; index < 8; index++) {
          const wire = await allocateDeviceWire(conn, 'alice', previous);
          assert(wire && wire !== 'held');
          allocated.push(wire.streamId);
          previous = wire.streamId;
        }
        return allocated;
      });
      streams.set(name, ids);
    }
    const all = [...streams.values()].flat();
    assertEquals(new Set(all).size, all.length);
    assert(streams.get('home')!.every((id) => id % 2 === 1));
    assert(streams.get('edge_a')!.every((id) => id % 2 === 0));
  } finally {
    await f.close();
  }
});

Deno.test('owner control export advances after a sibling facade is revoked', async () => {
  const f = await multiFixture(2, async ({ home, tenant, hp, edges }) => {
    if (edges.length === 1) {
      await exportOwnerControl(home, tenant, hp, edges[0].bundle.id);
    }
  });
  try {
    const [a, b] = f.edges;
    const multi = await exportOwnerControl(f.home, f.tenant, f.hp, a.bundle.id);
    assertEquals(ownerBody(multi).nodes.map((node) => node.node), [
      'home',
      'edge_a',
      'edge_b',
    ]);

    await f.hp.revoke(b.bundle.id);
    const next = await exportOwnerControl(f.home, f.tenant, f.hp, a.bundle.id);
    const body = ownerBody(next);
    assertEquals(body.revision, ownerBody(multi).revision + 1);
    assertEquals(body.nodes.map((node) => node.node), ['home', 'edge_a']);
  } finally {
    await f.close();
  }
});

Deno.test('single-facade export reuses its published bounded lane after sibling revocation', async () => {
  const f = await multiFixture(2, async ({ home, tenant, hp, edges }) => {
    if (edges.length === 1) {
      await exportOwnerControl(home, tenant, hp, edges[0].bundle.id);
    }
  });
  try {
    const [a, b] = f.edges;
    const multi = await exportOwnerControl(f.home, f.tenant, f.hp, b.bundle.id);
    const bounded = ownerBody(multi).nodes.find((node) =>
      node.node === b.name
    )!.lane;
    assert(bounded.last !== undefined);

    await f.hp.revoke(a.bundle.id);
    const single = await exportOwnerControl(
      f.home,
      f.tenant,
      f.hp,
      b.bundle.id,
    );
    const body = ownerBody(single);
    assertEquals(body.nodes.map((node) => node.node), ['home', 'edge_b']);
    assertEquals(body.nodes[1].lane, bounded);
    assertEquals(
      await exportOwnerControl(f.home, f.tenant, f.hp, b.bundle.id),
      single,
    );
  } finally {
    await f.close();
  }
});

Deno.test('multi-facade export preserves the published legacy lane after out-of-order enrollment', async () => {
  const f = await multiFixture(
    2,
    async ({ home, tenant, hp, edges }) => {
      if (edges.length === 2) {
        const initial = await exportOwnerControl(
          home,
          tenant,
          hp,
          edges[1].bundle.id,
        );
        assertEquals(ownerBody(initial).nodes[1].lane, {
          offset: 2,
          stride: 2,
        });
      }
    },
    true,
  );
  try {
    await f.confirmDeferred();
    const multi = await exportOwnerControl(
      f.home,
      f.tenant,
      f.hp,
      f.edges[1].bundle.id,
    );
    const body = ownerBody(multi);
    const a = body.nodes.find((node) => node.node === 'edge_a')!.lane;
    const b = body.nodes.find((node) => node.node === 'edge_b')!.lane;
    assertEquals(b, { offset: 2, stride: 2 });
    assert(a.last !== undefined);
    assert(a.offset % 2 === 1, 'the new facade must use the disjoint odd lane');
  } finally {
    await f.close();
  }
});

Deno.test('tenant authority accepts every enrolled sibling and resolves device conflicts deterministically', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'tenant-multi-authority-' });
  const store = await openStore(settings(dir), {
    schemas: { server: serverSchema, tenant: tenantSchema },
  });
  try {
    const db = await store.tenant(SERVER, { create: true });
    const home = {
      node: 'home',
      incarnation: 'home-inc',
      homeIncarnation: 'home-inc',
      edgeNode: 'edge_a',
      edgeIncarnation: 'a-inc',
    };
    const a = { node: 'edge_a', incarnation: 'a-inc' };
    const b = { node: 'edge_b', incarnation: 'b-inc' };
    await db.tx((conn) =>
      activateTenantAuthority(conn, home, undefined, undefined, [a])
    );
    await db.tx((conn) =>
      activateTenantAuthority(
        conn,
        { ...home, edgeNode: b.node, edgeIncarnation: b.incarnation },
        undefined,
        undefined,
        [a, b],
      )
    );
    assertEquals(await db.tx((conn) => tenantAuthorityPeers(conn)), [a, b]);
    assertEquals(await db.tx((conn) => tenantAuthoritySources(conn)), [
      { node: 'home', incarnation: 'home-inc' },
      a,
      b,
    ]);

    const facts: AuthorityFact[] = [
      {
        id: canonicalJson(['home', 'home-inc', 1]),
        node: 'home',
        incarnation: 'home-inc',
        seq: 1,
        localpart: 'alice',
        kind: 'device',
        deviceId: 'SHARED',
      },
      {
        id: canonicalJson(['edge_b', 'b-inc', 1]),
        node: 'edge_b',
        incarnation: 'b-inc',
        seq: 1,
        localpart: 'alice',
        kind: 'device',
        deviceId: 'SHARED',
      },
      {
        id: canonicalJson(['edge_a', 'z-inc', 1]),
        node: 'edge_a',
        incarnation: 'z-inc',
        seq: 1,
        localpart: 'alice',
        kind: 'device',
        deviceId: 'SHARED',
      },
      {
        id: canonicalJson(['edge_a', 'a-inc', 99]),
        node: 'edge_a',
        incarnation: 'a-inc',
        seq: 99,
        localpart: 'alice',
        kind: 'device',
        deviceId: 'SHARED',
      },
    ];
    for (const fact of facts) {
      await db.execute('INSERT INTO authority_facts VALUES(?,?,?,?,?,?,?)', [
        fact.id,
        fact.node,
        fact.incarnation,
        fact.seq,
        fact.localpart,
        fact.kind,
        canonicalJson(fact),
      ]);
    }
    const winner = () =>
      db.tx((conn) => registryDevice(conn, 'alice', 'SHARED'));
    assertEquals((await winner())?.node, 'home');
    await db.execute('DELETE FROM authority_facts WHERE id=?', [facts[0].id]);
    assertEquals((await winner())?.id, facts[3].id);
    await db.execute('DELETE FROM authority_facts WHERE id=?', [facts[3].id]);
    assertEquals((await winner())?.id, facts[2].id);
    await db.execute('DELETE FROM authority_facts WHERE id=?', [facts[2].id]);
    assertEquals((await winner())?.id, facts[1].id);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('domain source validation accepts sibling-authored operations and rejects strangers', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'tenant-multi-domain-' });
  const store = await openStore(settings(dir), {
    schemas: { server: serverSchema, tenant: tenantSchema },
  });
  try {
    const db = await store.tenant(SERVER, { create: true });
    const identity: AuthorityIdentity = {
      node: 'home',
      incarnation: 'home-inc',
      homeIncarnation: 'home-inc',
      edgeNode: 'edge_a',
      edgeIncarnation: 'a-inc',
    };
    const peers = [
      { node: 'edge_a', incarnation: 'a-inc' },
      { node: 'edge_b', incarnation: 'b-inc' },
    ];
    await db.tx((conn) =>
      activateTenantAuthority(conn, identity, undefined, undefined, peers)
    );
    const operation = {
      operationId: 'operation',
      source: 'edge_b',
      incarnation: 'b-inc',
      sequence: 1,
      stream: 'register:account-data',
      semanticKey: 'account-data',
      kind: 'account-data',
      context: [],
      payloadHash: '0'.repeat(64),
      payload: '{}',
    } satisfies RegisterOperation;
    await db.tx((conn) => requireTenantDomainSource(conn, operation, 'alice'));
    await assertRejects(
      () =>
        db.tx((conn) =>
          requireTenantDomainSource(
            conn,
            { ...operation, source: 'edge_c', incarnation: 'c-inc' },
            'alice',
          )
        ),
      Error,
      'domain source unavailable',
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

async function pumpFacade(
  f: Awaited<ReturnType<typeof multiFixture>>,
  index: number,
  destination: string,
  sent: unknown[],
) {
  const edge = f.edges[index];
  const stream = {
    source: 'home',
    incarnation: edge.bundle.id,
    stream: 'egress:' + destination,
  };
  const head = await edge.journal.heads('home', 'in', stream);
  const page = await f.hj.page(
    edge.name,
    'out',
    stream,
    head.received.sequence,
    LIMITS,
  );
  assertEquals(page.records.length, 1);
  await edge.journal.receive('home', page.records);
  const owner = new EgressOwner(
    await edge.store.server(),
    edge.fp,
    (envelope) => {
      sent.push(envelope);
      return Promise.resolve({ pdus: {} });
    },
    () => Promise.resolve(true),
  );
  while (await owner.apply(edge.journal, stream)) {
    // Drain the proposal prefix.
  }
  const applied = await f.hj.acknowledged(edge.name, stream);
  const ack = await edge.journal.acknowledgement(
    'home',
    stream,
    applied.applied,
    LIMITS,
  );
  await f.hj.ack(edge.name, stream, ack.received, ack.applied, ack.results);
}

Deno.test('facade egress fails over a dead or revoked route with the identical frozen transaction', async (t) => {
  for (const revoked of [false, true]) {
    await t.step(
      revoked ? 'revoked primary' : 'unreachable primary',
      async () => {
        const f = await multiFixture(2);
        try {
          const destination = 'remote.test';
          const candidate = {
            destination,
            txnId: 'frozen-txn',
            body: JSON.stringify({
              origin: SERVER,
              origin_server_ts: 1,
              pdus: [],
              edus: [],
            }),
          };
          await (await f.home.server()).execute(
            'INSERT INTO facade_egress_routes VALUES(?,?,?)',
            [destination, f.edges[0].name, f.edges[0].bundle.id],
          );
          if (revoked) await f.hp.revoke(f.edges[0].bundle.id);
          const sent: unknown[] = [];
          const home = new HomeEgress(
            await f.home.server(),
            f.hp,
            f.hj,
            f.edges.map((edge) => edge.name),
            'facade',
            () => {
              throw new Error('facade mode must not use direct dispatch');
            },
            () => {},
            undefined,
            undefined,
            undefined,
            (node) => node === f.edges[1].name,
          );
          await assertRejects(
            () => home.dispatch(candidate),
            Error,
            'awaits its destination owner',
          );
          assertEquals(
            await (await f.home.server()).query(
              'SELECT peer,pairing FROM facade_egress_routes WHERE destination=?',
              [destination],
            ),
            [{ peer: f.edges[1].name, pairing: f.edges[1].bundle.id }],
          );
          await pumpFacade(f, 1, destination, sent);
          assertEquals(await home.dispatch(candidate), { pdus: {} });
          assertEquals(sent, [{ ...candidate, mode: 'facade' }]);
          assertEquals(await f.hj.streams(f.edges[0].name, 'out'), []);

          const other = {
            ...candidate,
            destination: 'other.test',
            txnId: 'new',
          };
          await assertRejects(() => home.dispatch(other), Error, 'awaits');
          assertEquals(
            await (await f.home.server()).query(
              'SELECT peer FROM facade_egress_routes WHERE destination=?',
              [other.destination],
            ),
            [{ peer: f.edges[1].name }],
          );
        } finally {
          await f.close();
        }
      },
    );
  }
});

Deno.test('unreachable facade failover preserves retained mode after direct reconfiguration', async () => {
  const f = await multiFixture(2);
  try {
    const db = await f.home.server();
    const [r1, r2] = f.edges;
    const destination = 'remote.test';
    const candidate = {
      destination,
      txnId: 'retained-mode-failover-txn',
      body: JSON.stringify({
        origin: SERVER,
        origin_server_ts: 1,
        pdus: [],
        edus: [],
      }),
    };
    await db.execute('INSERT INTO facade_egress_routes VALUES(?,?,?)', [
      destination,
      r1.name,
      r1.bundle.id,
    ]);

    let mode: 'facade' | 'direct' = 'facade';
    let r1Reachable = true;
    const direct: unknown[] = [];
    const sent: unknown[] = [];
    const home = new HomeEgress(
      db,
      f.hp,
      f.hj,
      f.edges.map((edge) => edge.name),
      () => mode,
      (envelope) => {
        direct.push(envelope);
        return Promise.resolve({ pdus: {} });
      },
      () => {},
      undefined,
      undefined,
      undefined,
      (node) => node === r2.name || (node === r1.name && r1Reachable),
    );

    await assertRejects(
      () => home.dispatch(candidate),
      Error,
      'awaits its destination owner',
    );
    mode = 'direct';
    r1Reachable = false;
    await assertRejects(
      () => home.dispatch(candidate),
      Error,
      'awaits its destination owner',
    );

    await pumpFacade(f, 1, destination, sent);
    assertEquals(await home.dispatch(candidate), { pdus: {} });
    assertEquals(sent, [{ ...candidate, mode: 'facade' }]);
    assertEquals(direct, []);
  } finally {
    await f.close();
  }
});

Deno.test('interrupted sibling failover keeps its route until the retained proposal is durable', async () => {
  const f = await multiFixture(2);
  try {
    const db = await f.home.server();
    const [r1, r2] = f.edges;
    const destination = 'remote.test';
    const candidate = {
      destination,
      txnId: 'interrupted-retained-failover-txn',
      body: JSON.stringify({
        origin: SERVER,
        origin_server_ts: 1,
        pdus: [],
        edus: [],
      }),
    };
    await db.execute('INSERT INTO facade_egress_routes VALUES(?,?,?)', [
      destination,
      r1.name,
      r1.bundle.id,
    ]);

    let mode: 'facade' | 'direct' = 'facade';
    let r1Reachable = true;
    const direct: unknown[] = [];
    const sent: unknown[] = [];
    const home = new HomeEgress(
      db,
      f.hp,
      f.hj,
      f.edges.map((edge) => edge.name),
      () => mode,
      (envelope) => {
        direct.push(envelope);
        return Promise.resolve({ pdus: {} });
      },
      () => {},
      undefined,
      undefined,
      undefined,
      (node) => node === r2.name || (node === r1.name && r1Reachable),
    );

    await assertRejects(
      () => home.dispatch(candidate),
      Error,
      'awaits its destination owner',
    );
    mode = 'direct';
    r1Reachable = false;

    const stream = {
      source: 'home',
      incarnation: r2.bundle.id,
      stream: 'egress:' + destination,
    };
    const proposalId = 'egress:propose:' + canonicalJson([
      destination,
      candidate.txnId,
    ]);
    const append = f.hj.append.bind(f.hj);
    f.hj.append = (peer, record) =>
      peer === r2.name && record.operationId === proposalId
        ? Promise.reject(new Error('interrupted sibling proposal append'))
        : append(peer, record);
    try {
      await assertRejects(
        () => home.dispatch(candidate),
        Error,
        'interrupted sibling proposal append',
      );
    } finally {
      f.hj.append = append;
    }
    assertEquals(
      await db.query(
        'SELECT peer,pairing FROM facade_egress_routes WHERE destination=?',
        [destination],
      ),
      [{ peer: r1.name, pairing: r1.bundle.id }],
    );
    assertEquals(await f.hj.outgoing(r2.name, stream, proposalId), null);
    assertEquals(direct, []);

    await assertRejects(
      () => home.dispatch(candidate),
      Error,
      'awaits its destination owner',
    );
    assertEquals(
      (await f.hj.outgoing(r2.name, stream, proposalId))?.record.payload,
      { kind: 'propose', ...candidate, mode: 'facade' },
    );
    assertEquals(
      await db.query(
        'SELECT peer,pairing FROM facade_egress_routes WHERE destination=?',
        [destination],
      ),
      [{ peer: r2.name, pairing: r2.bundle.id }],
    );

    await pumpFacade(f, 1, destination, sent);
    assertEquals(await home.dispatch(candidate), { pdus: {} });
    assertEquals(sent, [{ ...candidate, mode: 'facade' }]);
    assertEquals(direct, []);
  } finally {
    await f.close();
  }
});

Deno.test('retired frozen facade egress fails over through its original custody', async () => {
  const f = await multiFixture(2);
  try {
    const db = await f.home.server();
    const [a, b] = f.edges;
    const destination = 'remote.test';
    const candidate = {
      destination,
      txnId: 'retired-frozen-txn',
      body: JSON.stringify({
        origin: SERVER,
        origin_server_ts: 1,
        pdus: [],
        edus: [],
      }),
    };
    const batch = {
      txnId: candidate.txnId,
      body: candidate.body,
      rows: [],
      sources: [],
    };
    await db.execute('INSERT INTO facade_egress_routes VALUES(?,?,?)', [
      destination,
      a.name,
      a.bundle.id,
    ]);
    assert(await freezeBatch(db, destination, batch));

    let primaryReachable = true;
    const sent: unknown[] = [];
    const home = new HomeEgress(
      db,
      f.hp,
      f.hj,
      f.edges.map((edge) => edge.name),
      'facade',
      () => {
        throw new Error('facade mode must not use direct dispatch');
      },
      () => {},
      undefined,
      undefined,
      undefined,
      (node) => node === b.name || (node === a.name && primaryReachable),
    );
    await assertRejects(
      () => home.dispatch(candidate),
      Error,
      'awaits its destination owner',
    );
    assertEquals(await frozenBatch(db, destination, true), batch);

    await f.hp.revoke(a.bundle.id);
    primaryReachable = false;
    await assertRejects(
      () => home.dispatch(candidate),
      Error,
      'awaits its destination owner',
    );
    assertEquals(
      await db.query(
        'SELECT pairing,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
        [destination, candidate.txnId],
      ),
      [{ pairing: a.bundle.id, result_json: null }],
    );

    await pumpFacade(f, 1, destination, sent);
    assertEquals(await home.dispatch(candidate), { pdus: {} });
    assertEquals(sent, [{ ...candidate, mode: 'facade' }]);
    assertEquals(
      await db.query(
        'SELECT pairing,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
        [destination, candidate.txnId],
      ),
      [{ pairing: a.bundle.id, result_json: '{"pdus":{}}' }],
    );
    assertEquals(
      await db.query(
        'SELECT peer,pairing FROM facade_egress_routes WHERE destination=?',
        [destination],
      ),
      [{ peer: b.name, pairing: b.bundle.id }],
    );
  } finally {
    await f.close();
  }
});

Deno.test('direct egress does not stall behind unreachable facades', async () => {
  const f = await multiFixture(2);
  try {
    const candidate = {
      destination: 'remote.test',
      txnId: 'direct-txn',
      body: JSON.stringify({
        origin: SERVER,
        origin_server_ts: 1,
        pdus: [],
        edus: [],
      }),
    };
    await (await f.home.server()).execute(
      'INSERT INTO facade_egress_routes VALUES(?,?,?)',
      [candidate.destination, f.edges[0].name, f.edges[0].bundle.id],
    );
    const sent: unknown[] = [];
    const home = new HomeEgress(
      await f.home.server(),
      f.hp,
      f.hj,
      f.edges.map((edge) => edge.name),
      'direct',
      (envelope) => {
        sent.push(envelope);
        return Promise.resolve({ pdus: {} });
      },
      () => {},
      undefined,
      undefined,
      undefined,
      () => false,
    );
    assertEquals(await home.dispatch(candidate), { pdus: {} });
    assertEquals(sent, [{ ...candidate, mode: 'direct' }]);
    assertEquals(await f.hj.streams(f.edges[0].name, 'out'), []);
    assertEquals(await f.hj.streams(f.edges[1].name, 'out'), []);
  } finally {
    await f.close();
  }
});

Deno.test('canonical operation identity is deterministic and rejects payload tampering', () => {
  const payload = { z: [1, true], a: 'value' };
  const id = canonicalOperationId('edge_a', 'incarnation', 'op-1', payload);
  assertEquals(
    id,
    canonicalOperationId('edge_a', 'incarnation', 'op-1', {
      a: 'value',
      z: [1, true],
    }),
  );
  assertEquals(canonicalOperationId(id, payload), id);
  assertThrows(
    () => canonicalOperationId(id, { ...payload, a: 'tampered' }),
    LinkError,
    'canonical operation payload digest mismatch',
  );
  assertThrows(
    () => canonicalOperationId({ ...id, payloadHash: '0'.repeat(64) }, payload),
    LinkError,
    'canonical operation payload digest mismatch',
  );
});
