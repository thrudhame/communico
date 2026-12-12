import { assert, assertEquals, assertRejects } from '@std/assert';
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { capabilities } from '#engine/facade/capabilities.ts';
import {
  publishCustodyCut,
  publishCustodySettlement,
  requireLocalCustodyCut,
  stageOwnerControlHead,
} from '#engine/facade/egress-custody.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { appendRecord, Journal } from '#engine/facade/journal.ts';
import {
  exportOwnerControl,
  type OwnerControl,
  OwnerControls,
  publicationIdentity,
} from '#engine/facade/ownership.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import {
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  OWNER_CONTROL_CAPABILITY,
  OWNER_REPLACEMENT_CAPABILITY,
  RETAINED_REPLAY_READERS,
} from '#engine/facade/protocol.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { VerificationUnavailable } from '#engine/facade/signing-authority.ts';
import { bounded } from './helpers/server-process.ts';
import { historicalServerSchema } from './fixtures/server-schema-history.ts';
import { historicalTenantSchema } from './fixtures/tenant-schema-history.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import {
  allocateDeviceWire,
  installDeviceStreamFloor,
  retainDeviceWire,
} from '#engine/tenant/device-stream.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { rebaseRestoredDeviceStreams } from '#engine/tenant/changes.ts';
import {
  acceptsTenantAuthority,
  tenantAuthority,
} from '#engine/tenant/session-authority.ts';
import { type App } from '#engine/app.ts';
import { config, setConfigForTests } from '#engine/config.ts';
import { startHttp } from './http-app.ts';
import { fedCaller, remoteServer } from './http-federation.ts';
import { loginUser } from '#engine/tenant/users.ts';
import { updateDeviceName } from '#engine/tenant/devices.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { validateUpload } from '#engine/tenant/e2ee.ts';
import {
  b64encodeStd,
  exportPublicKeyRaw,
  generateSigningKeypair,
  signJson,
} from '#engine/signing-primitives.js';

async function fixture(app?: App) {
  const dir = await Deno.makeTempDir({ prefix: 'facade-ownership-' });
  const open = (name: string) =>
    openStore({
      dir: dir + '/' + name,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  const home = app?.store ?? await open('home');
  let edgePath = 'edge';
  let edge = await open(edgePath);
  const tenant = app?.tenant ??
    await openTenant(home, 'logical.test', { create: true });
  let node = await initializeNode(
    await edge.server(),
    'logical.test',
    'edge_a',
  );
  const hp = new Pairings(
    await home.server(),
    tenant.signer(),
    tenant.publicB64,
    'a'.repeat(64),
  );
  let fp = new Pairings(
    await edge.server(),
    node.signer(),
    node.publicKey,
    'b'.repeat(64),
    node,
  );
  let bundle;
  async function enroll() {
    bundle = await hp.create({
      node: 'edge_a',
      url: 'https://facade.test',
      facadePin: 'b'.repeat(64),
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await fp.accept(bundle);
    await hp.confirm(
      bundle.id,
      await fp.complete(
        bundle.id,
        await hp.grant(
          bundle.id,
          await fp.challenge(bundle.id, bundle.secret, 'a'.repeat(64)),
        ),
        'a'.repeat(64),
      ),
    );
    return bundle;
  }
  let binding = await enroll();
  await enrolledTenant(edge, fp, 'logical.test', 'edge_a');
  const journal = async (supported = LINK_SUPPORTED) =>
    new Journal(await edge.server(), supported);
  const owner = async () =>
    new OwnerControls(
      await edge.server(),
      await edge.tenant('logical.test'),
      fp,
      node,
    );
  const emit = () => exportOwnerControl(home, tenant, hp, binding.id);
  return {
    home,
    tenant,
    node,
    hp,
    edge: () => edge,
    pairings: () => fp,
    owner,
    journal,
    emit,
    async receive() {
      const record = await emit();
      await (await journal()).receive('home', [record]);
      return record;
    },
    async reenroll(replacement: boolean | 'legacy' = false) {
      await fp.retire(await hp.revoke(binding.id), 'a'.repeat(64));
      if (replacement) {
        await edge.close();
        edgePath = replacement === 'legacy' ? 'edge' : 'fresh-' + binding.id;
        edge = await open(edgePath);
        node = await initializeNode(
          await edge.server(),
          'logical.test',
          'edge_a',
        );
        fp = new Pairings(
          await edge.server(),
          node.signer(),
          node.publicKey,
          'b'.repeat(64),
          node,
        );
      }
      binding = await enroll();
      if (replacement) await enrolledTenant(edge, fp, 'logical.test', 'edge_a');
    },
    async reopen() {
      await edge.close();
      edge = await open(edgePath);
      fp = new Pairings(
        await edge.server(),
        node.signer(),
        node.publicKey,
        'b'.repeat(64),
        node,
      );
    },
    async changed(payload: unknown, operation: string) {
      const grant = await fp.active();
      return await new Journal(await home.server(), LINK_SUPPORTED).append(
        'edge_a',
        {
          source: 'home',
          incarnation: grant.body.transcript.body.context.id,
          stream: 'owner-control',
          type: 'owner-control',
          version: 1,
          operationId: operation,
          payload,
        },
      );
    },
    async close() {
      if (!app) await home.close();
      await edge.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('empty retained owner-control cut releases local admission across reopen', async function testEmptyCustodyCut() {
  const f = await fixture();
  try {
    const retired =
      (await f.pairings().active()).body.transcript.body.context.id;
    await f.emit();
    await f.reenroll(true);
    const ordinary = await f.emit();
    const { incarnation: pairing } = ordinary;
    const readers = [...LINK_SUPPORTED, ...RETAINED_REPLAY_READERS];
    const home = await f.home.server();
    const edge = await f.edge().server();
    const homeJournal = new Journal(home, readers);
    const journal = await f.journal(readers);
    const limits = { maxItems: 10, maxBytes: 100_000 };
    const unextended = await homeJournal.page(
      'edge_a',
      'out',
      ordinary,
      0,
      limits,
      false,
    );
    await home.tx((conn) =>
      publishCustodyCut(conn, 'edge_a', pairing, retired, [], [])
    );
    const ordinaryPage = await homeJournal.page(
      'edge_a',
      'out',
      ordinary,
      0,
      limits,
      false,
    );
    assertEquals(ordinaryPage.records, unextended.records);
    const retainedPage = await homeJournal.page(
      'edge_a',
      'out',
      ordinary,
      0,
      limits,
    );
    assertEquals(retainedPage.records[1].payload, {
      kind: 'custody-cut',
      retired,
      destinations: [],
    });
    await journal.receive(
      'home',
      retainedPage.records,
      {
        stage: stageOwnerControlHead(
          retainedPage.records,
          retainedPage.head,
          true,
        ),
      },
    );
    const owner = await f.owner();
    assert(await owner.apply(journal, ordinary));
    await assertRejects(
      () =>
        edge.tx((conn) => requireLocalCustodyCut(conn, pairing, 'peer.test')),
      LinkError,
      'retired destination custody',
    );
    assert(await owner.apply(journal, ordinary));
    await f.reopen();
    await (await f.edge().server()).tx(async function admitAfterEmptyCut(conn) {
      await requireLocalCustodyCut(conn, pairing, 'peer.test');
      await requireLocalCustodyCut(conn, pairing, 'other.test');
    });
  } finally {
    await f.close();
  }
});

Deno.test('retained custody suffix on legacy resume holds new egress until settlement', async function testResumedCustodyCut() {
  const f = await fixture();
  try {
    const retired =
      (await f.pairings().active()).body.transcript.body.context.id;
    await f.emit();
    await f.reenroll(true);
    const ordinary = await f.emit();
    const pairing = ordinary.incarnation;
    const home = await f.home.server();
    const readers = [...LINK_SUPPORTED, ...RETAINED_REPLAY_READERS];
    const legacy = await f.journal();
    const homeJournal = new Journal(home, readers);
    const limits = { maxItems: 10, maxBytes: 100_000 };
    const destination = 'peer.test';
    const oldSend = {
      destination,
      txnId: 'retired-1',
      body: '{}',
      mode: 'facade',
    };
    await home.tx((conn) =>
      publishCustodyCut(conn, 'edge_a', pairing, retired, [], [oldSend])
    );
    const prefix = await homeJournal.page(
      'edge_a',
      'out',
      ordinary,
      0,
      limits,
      false,
    );
    assertEquals(prefix.records, [ordinary]);
    await legacy.receive('home', prefix.records, {
      stage: stageOwnerControlHead(prefix.records, prefix.head, false),
    });
    assert(await (await f.owner()).apply(legacy, ordinary));
    const capable = await f.journal(readers);
    const suffix = await homeJournal.page(
      'edge_a',
      'out',
      ordinary,
      ordinary.sequence,
      limits,
    );
    assertEquals(suffix.records.map((record) => record.sequence), [2]);
    await capable.receive('home', suffix.records, {
      stage: stageOwnerControlHead(suffix.records, suffix.head, true),
    });
    await legacy.receive('home', prefix.records, {
      stage: stageOwnerControlHead(prefix.records, prefix.head, false),
    });
    await f.reopen();
    const edge = await f.edge().server();
    const admit = async function admit(target: string) {
      await edge.tx((conn) =>
        requireLocalCustodyCut(conn, pairing, target, true)
      );
    };
    const admitAffected = async function admitAffected() {
      await admit(destination);
    };
    await assertRejects(
      admitAffected,
      LinkError,
      'retired destination custody',
      'receipt of the resumed suffix must hold admission before application',
    );
    const journal = await f.journal(readers);
    const owner = await f.owner();
    assert(await owner.apply(journal, ordinary));
    await admit('other.test');
    await assertRejects(
      admitAffected,
      LinkError,
      'retired destination custody',
    );
    const { record } = await home.tx((conn) =>
      publishCustodySettlement(conn, 'edge_a', pairing, retired, oldSend)
    );
    assert(record);
    await journal.receive('home', [record], {
      stage: stageOwnerControlHead([record], record, true),
    });
    await admit('other.test');
    await assertRejects(
      admitAffected,
      LinkError,
      'retired destination custody',
    );
    assert(await owner.apply(journal, ordinary));
    await admitAffected();
  } finally {
    await f.close();
  }
});

Deno.test('F2 ownership control is signed, durable, first-ingress and isolated from F1 capability requirements', async () => {
  const f = await fixture();
  try {
    const old = await f.journal(LINK_CAPABILITIES);
    const record = await f.emit();
    await assertRejects(
      () => old.receive('home', [record]),
      LinkError,
      'unsupported record type',
    );
    assertEquals(await old.streams('home', 'in'), []);
    const journal = await f.journal();
    await journal.receive('home', [record]);
    const owner = await f.owner();
    await assertRejects(
      () => owner.ready(),
      VerificationUnavailable,
      'ownership control unavailable',
    );
    assertEquals(await owner.apply(journal, record), true);
    const body = await owner.ready();
    assertEquals(body.policy, 'first-ingress');
    assertEquals(body.collision, 'home-wins');
    assertEquals(body.nodes.map((n) => [n.node, n.lane]), [
      ['home', { offset: 1, stride: 2 }],
      ['edge_a', { offset: 2, stride: 2 }],
    ]);
    assertEquals(
      await f.emit(),
      record,
      'unchanged control emits no new journal record',
    );
    assertEquals(
      (await journal.heads('home', 'in', record)).applied.sequence,
      record.sequence,
    );
    const domain = await publicationIdentity(await f.edge().server(), 'edge_a');
    await f.reopen();
    assertEquals(
      await publicationIdentity(await f.edge().server(), 'edge_a'),
      domain,
    );
    assertEquals(await (await f.owner()).ready(), body);
    assertEquals(
      await (await f.owner()).apply(await f.journal(), record),
      false,
    );
    assertEquals(
      capabilities('facade').gate(
        new Request('https://logical.test/_matrix/client/v3/login', {
          method: 'POST',
        }),
        () => true,
      )?.status,
      404,
    );
    assert(!canonicalJson(record).includes('private_key'));
    assert(!canonicalJson(record).includes('secretHash'));
  } finally {
    await f.close();
  }
});

Deno.test('owner readiness revalidates authority after asynchronous activation reads', async () => {
  const f = await fixture();
  try {
    const record = await f.receive();
    await (await f.owner()).apply(await f.journal(), record);
    const server = await f.edge().server();
    const grant = await f.pairings().active();
    let revoked = false;
    const owner = new OwnerControls(
      {
        ...server,
        query: async (...args: Parameters<typeof server.query>) => {
          const rows = await server.query(...args);
          if (!revoked && args[0].includes('facade_owner_activation')) {
            revoked = true;
            await f.pairings().retire(
              await f.hp.revoke(grant.body.transcript.body.context.id),
              'a'.repeat(64),
            );
          }
          return rows;
        },
      },
      await f.edge().tenant('logical.test'),
      f.pairings(),
      f.node,
    );
    await assertRejects(
      () => owner.ready(),
      LinkError,
      'ownership grant changed',
    );
    assert(revoked);
  } finally {
    await f.close();
  }
});

Deno.test('control rejects forged authority, same-revision substitution and revision regression without apply ACK', async () => {
  const f = await fixture();
  try {
    const initial = await f.receive();
    const journal = await f.journal();
    const owner = await f.owner();
    await owner.apply(journal, initial);
    const baseline = await owner.ready();
    const payload = structuredClone(initial.payload) as {
      body: Record<string, unknown>;
      signature: string;
    };
    payload.body.revision = baseline.revision + 1;
    const forged = await f.changed(payload, 'forged');
    await journal.receive('home', [forged]);
    await assertRejects(
      () => owner.apply(journal, forged),
      LinkError,
      'signature',
    );
    assertEquals(
      (await journal.heads('home', 'in', forged)).applied.sequence,
      initial.sequence,
    );
    assertEquals(await owner.ready(), baseline);
    // Inspect signed candidates directly through distinct streams/fixtures below:
    // a blocked source record cannot be skipped to make its successor pass.
  } finally {
    await f.close();
  }
});

for (
  const kind of [
    'substitution',
    'regression',
    'wrong-incarnation',
    'unsupported',
  ] as const
) {
  Deno.test(`owner-control refuses signed ${kind} before local activation`, async () => {
    const f = await fixture();
    try {
      const initial = await f.receive();
      const owner = await f.owner();
      const journal = await f.journal();
      await owner.apply(journal, initial);
      const body = structuredClone(
        (initial.payload as { body: Record<string, unknown> }).body,
      );
      let last = initial;
      if (kind === 'substitution') {
        (body.nodes as { incarnation: string }[])[0].incarnation =
          'different-home-incarnation';
      }
      if (kind === 'regression') {
        const newer = { ...body, revision: 2 };
        last = await f.changed({
          body: newer,
          signature: await f.tenant.signer().sign(canonicalJson(newer)),
        }, 'newer');
        await journal.receive('home', [last]);
        await owner.apply(journal, last);
      }
      if (kind === 'wrong-incarnation') {
        const nodes = body.nodes as { incarnation: string }[];
        nodes[1].incarnation = 'restored-other-store';
        body.revision = Number(body.revision) + 1;
      }
      if (kind === 'unsupported') {
        body.required = [{ type: 'account-auth', version: 99 }];
        body.revision = Number(body.revision) + 1;
      }
      const record = await f.changed({
        body,
        signature: await f.tenant.signer().sign(canonicalJson(body)),
      }, kind);
      await journal.receive('home', [record]);
      await assertRejects(() => owner.apply(journal, record), LinkError);
      assertEquals(
        (await journal.heads('home', 'in', record)).applied.sequence,
        last.sequence,
      );
      assertEquals(
        (await owner.ready()).revision,
        kind === 'regression' ? 2 : 1,
      );
    } finally {
      await f.close();
    }
  });
}

Deno.test('AUTHFLAKE: ownership revision advance waits for the tenant install, not a terminal refusal', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let installing: Promise<boolean> | undefined;
  try {
    const first = await f.receive();
    const journal = await f.journal();
    await (await f.owner()).apply(journal, first);
    const body = { ...(await (await f.owner()).ready()), revision: 2 };
    const record = await f.changed({
      body,
      signature: await f.tenant.signer().sign(canonicalJson(body)),
    }, 'advance');
    await journal.receive('home', [record]);
    const tenant = await f.edge().tenant('logical.test');
    const owner = new OwnerControls(
      await f.edge().server(),
      {
        ...tenant,
        tx: async (fn, options) => {
          entered.resolve();
          await release.promise;
          return await tenant.tx(fn, options);
        },
      },
      f.pairings(),
      f.node,
    );
    installing = owner.apply(journal, record);
    installing.catch(entered.reject);
    await bounded(entered.promise);
    await assertRejects(
      () => (f.owner()).then((o) => o.ready()),
      VerificationUnavailable,
    );
    assertEquals(
      (await journal.heads('home', 'in', record)).applied.sequence,
      first.sequence,
    );
    release.resolve();
    assertEquals(await bounded(installing), true);
    assertEquals((await (await f.owner()).ready()).revision, 2);
  } finally {
    release.resolve();
    await installing?.catch(() => {});
    await f.close();
  }
});

for (const corruption of ['material', 'hash'] as const) {
  Deno.test(`AUTHFLAKE: equal-revision ownership ${corruption} corruption stays terminal`, async () => {
    const f = await fixture();
    try {
      const record = await f.receive();
      await (await f.owner()).apply(await f.journal(), record);
      const tenant = await f.edge().tenant('logical.test');
      if (corruption === 'material') {
        await tenant.execute('UPDATE facade_owner_controls SET signed_json=?', [
          '{}',
        ]);
      } else {
        for (const db of [await f.edge().server(), tenant]) {
          await db.execute('UPDATE facade_owner_activation SET body_hash=?', [
            'bad-hash',
          ]);
          await db.execute('UPDATE facade_owner_controls SET body_hash=?', [
            'bad-hash',
          ]);
        }
      }
      const error = await assertRejects(
        () => (f.owner()).then((o) => o.ready()),
        MatrixError,
      );
      assertEquals(error instanceof VerificationUnavailable, false);
    } finally {
      await f.close();
    }
  });
}

Deno.test('cross-file mixed control remains unavailable and replays to completion after cold reopen', async () => {
  const f = await fixture();
  try {
    const record = await f.receive();
    const tenantDb = await f.edge().tenant('logical.test');
    const broken = new OwnerControls(
      await f.edge().server(),
      {
        ...tenantDb,
        tx: () => Promise.reject(new Error('injected tenant commit failure')),
      },
      f.pairings(),
      f.node,
    );
    const journal = await f.journal();
    await assertRejects(
      () => broken.apply(journal, record),
      Error,
      'injected tenant',
    );
    assertEquals(
      (await journal.heads('home', 'in', record)).applied.sequence,
      0,
    );
    await assertRejects(
      () => (f.owner()).then((owner) => owner.ready()),
      MatrixError,
    );
    await f.reopen();
    await (await f.owner()).apply(await f.journal(), record);
    assertEquals((await (await f.owner()).ready()).revision, 1);
    assertEquals(
      (await (await f.journal()).heads('home', 'in', record)).applied.sequence,
      1,
    );
  } finally {
    await f.close();
  }
});

for (const version of [35, 36]) {
  Deno.test(`ownership schemas upgrade released server${version}/tenant21 to the same schema as fresh creation`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'owner-control-upgrade-' });
    const cfg = (suffix: string) => ({
      dir: dir + '/' + suffix,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    });
    let old = await openStore(cfg('upgrade'), {
      schemas: {
        server: historicalServerSchema(version),
        tenant: historicalTenantSchema(21),
      },
    });
    const fresh = await openStore(cfg('fresh'), {
      schemas: { server: serverSchema, tenant: tenantSchema },
    });
    try {
      const t = await openTenant(old, 'logical.test', { create: true });
      await t.tx((tx) => tx.users.insert('existing', 'Existing'));
      const key = t.publicB64;
      const ft = await openTenant(fresh, 'logical.test', { create: true });
      assert(ft.publicB64);
      await old.close();
      old = await openStore(cfg('upgrade'), {
        schemas: { server: serverSchema, tenant: tenantSchema },
      });
      assertEquals((await openTenant(old, 'logical.test')).publicB64, key);
      for (const kind of ['server', 'tenant'] as const) {
        const left = kind === 'server'
          ? await old.server()
          : await old.tenant('logical.test');
        const right = kind === 'server'
          ? await fresh.server()
          : await fresh.tenant('logical.test');
        const sql =
          "SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name";
        assertEquals(await left.query(sql), await right.query(sql));
      }
      assertEquals(
        (await openTenant(old, 'logical.test')).serverName,
        'logical.test',
      );
    } finally {
      await old.close();
      await fresh.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('re-enrollment fences old ownership control and preserves independent publication identity', async () => {
  const f = await fixture();
  try {
    const record = await f.receive();
    await (await f.owner()).apply(await f.journal(), record);
    const domain = await publicationIdentity(await f.edge().server(), 'edge_a');
    await f.reenroll();
    await assertRejects(
      () => (f.owner()).then((owner) => owner.ready()),
      MatrixError,
    );
    const next = await f.receive();
    await (await f.owner()).apply(await f.journal(), next);
    assertEquals((await (await f.owner()).ready()).pairing, next.incarnation);
    assertEquals(
      await publicationIdentity(await f.edge().server(), 'edge_a'),
      domain,
    );
    const server = await f.edge().server();
    await assertRejects(() => publicationIdentity(server, 'other'), LinkError);
  } finally {
    await f.close();
  }
});

Deno.test('home selects fresh facade ownership only after retirement', async function testFreshFacadeOwnerControl() {
  const f = await fixture();
  try {
    const old = await f.receive();
    await (await f.owner()).apply(await f.journal(), old);
    const home = await f.home.tenant('logical.test');
    const identity = await home.tx(tenantAuthority);
    assert(identity);
    await assertRejects(
      () =>
        f.hp.create({
          node: 'edge_a',
          url: 'https://facade.test',
          facadePin: 'b'.repeat(64),
          expires: Date.now() + 60000,
          required: [...LINK_CAPABILITIES],
        }),
      LinkError,
      'node already has a pairing',
    );
    await f.reenroll(true);
    const fresh = await f.emit().catch((cause) => {
      throw new Error('home must install control for the fresh facade', {
        cause,
      });
    });
    const oldReader = await f.journal(
      LINK_SUPPORTED.filter((cap) =>
        cap.type !== 'owner-control' || cap.version === 1
      ),
    );
    await assertRejects(
      () => oldReader.receive('home', [fresh]),
      LinkError,
      'unsupported record type',
    );
    assertEquals(
      (await oldReader.heads('home', 'in', fresh)).received.sequence,
      0,
    );
    assertEquals(await f.receive(), fresh);
    await (await f.owner()).apply(await f.journal(), fresh);
    const [, author] = (await (await f.owner()).ready()).nodes;
    assert(author.incarnation !== identity.edgeIncarnation);
    assertEquals(await home.tx(tenantAuthority), {
      ...identity,
      edgeIncarnation: author.incarnation,
    });
    await f.reopen();
    assertEquals(await f.emit(), fresh);
    assertEquals((await (await f.owner()).ready()).pairing, fresh.incarnation);
    await assertRejects(
      () => exportOwnerControl(f.home, f.tenant, f.hp, old.incarnation),
      LinkError,
      'ownership export requires paired home',
    );
  } finally {
    await f.close();
  }
});

async function signedDualReaderControl(f: Awaited<ReturnType<typeof fixture>>) {
  const grant = await f.pairings().active();
  const edge = grant.body.transcript.body;
  const home = await publicationIdentity(await f.home.server(), 'home');
  const body: OwnerControl = {
    kind: 'owner-control',
    server: f.tenant.serverName,
    pairing: edge.context.id,
    revision: 1,
    grantRevision: grant.body.revision,
    policy: 'first-ingress',
    collision: 'home-wins',
    nodes: [
      {
        node: 'home',
        incarnation: home.incarnation,
        lane: { offset: 1, stride: 2 },
      },
      {
        node: edge.context.node,
        incarnation: edge.incarnation,
        lane: { offset: 3, stride: 2, last: 5 },
      },
    ],
    required: [OWNER_CONTROL_CAPABILITY, OWNER_REPLACEMENT_CAPABILITY],
  };
  return { body, signature: await f.tenant.signer().sign(canonicalJson(body)) };
}

Deno.test('home refuses to publish a bounded owner control on v1', async function testBoundedOwnerPublication() {
  const f = await fixture();
  try {
    const signed = await signedDualReaderControl(f);
    const server = await f.home.server();
    const digest = createHash('sha256').update(canonicalJson(signed.body))
      .digest('hex');
    await server.execute('INSERT INTO facade_owner_controls VALUES(?,?,?,?)', [
      signed.body.pairing,
      1,
      digest,
      canonicalJson(signed),
    ]);
    await assertRejects(
      f.emit,
      LinkError,
      'ownership record differs from signed reader',
    );
    const journal = new Journal(server, LINK_SUPPORTED);
    const heads = await journal.heads('edge_a', 'out', {
      source: 'home',
      incarnation: signed.body.pairing,
      stream: 'owner-control',
    });
    assertEquals(heads.received.sequence, 0);
    assertEquals(
      await (await f.home.tenant(f.tenant.serverName)).tx(tenantAuthority),
      null,
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade refuses to activate a bounded owner control on v1', async function testBoundedOwnerActivation() {
  const f = await fixture();
  try {
    const signed = await signedDualReaderControl(f);
    const record = await f.changed(signed, 'dual-reader-owner-control');
    const journal = await f.journal();
    await journal.receive('home', [record]);
    const owner = await f.owner();
    await assertRejects(
      () => owner.apply(journal, record),
      LinkError,
      'ownership record differs from signed reader',
    );
    assertEquals(
      await (await f.edge().tenant(f.tenant.serverName)).tx(tenantAuthority),
      null,
    );
    assertEquals(
      (await journal.heads('home', 'in', record)).applied.sequence,
      0,
    );
  } finally {
    await f.close();
  }
});

Deno.test('owner control already published by main is retried without adding history', async function testLegacyOwnerControlRetry() {
  const f = await fixture();
  const db = await f.home.tenant(f.tenant.serverName);
  const open = f.home.tenant.bind(f.home);
  try {
    // The predecessor published on the server, but never installed on the
    // home tenant and so could not launch its even-lane allocator.
    f.home.tenant = async function failOwnerInstall(...args) {
      const db = await open(...args);
      return {
        ...db,
        tx: (fn, options) =>
          options?.readOnly
            ? db.tx(fn, options)
            : Promise.reject(new Error('stop before tenant install')),
      };
    };
    await assertRejects(f.emit, Error, 'stop before tenant install');
    f.home.tenant = open;
    assertEquals(await db.tx(tenantAuthority), null);
    await f.reenroll(true);
    const grant = await f.pairings().active();
    const pairing = grant.body.transcript.body.context.id;
    const server = await f.home.server();
    const home = await publicationIdentity(server, 'home');
    const node = grant.body.transcript.body;
    // Exact origin/main body and atomic publication, interrupted before the
    // tenant install. The old record must be reused, never reconstructed.
    const body = {
      kind: 'owner-control',
      server: f.tenant.serverName,
      pairing,
      revision: 1,
      grantRevision: grant.body.revision,
      policy: 'first-ingress',
      collision: 'home-wins',
      nodes: [
        {
          node: 'home',
          incarnation: home.incarnation,
          lane: { offset: 1, stride: 2 },
        },
        {
          node: node.context.node,
          incarnation: node.incarnation,
          lane: { offset: 2, stride: 2 },
        },
      ],
      required: [OWNER_CONTROL_CAPABILITY],
    };
    const signed = {
      body,
      signature: await f.tenant.signer().sign(canonicalJson(body)),
    };
    const digest = createHash('sha256').update(canonicalJson(body)).digest(
      'hex',
    );
    const record = await server.tx(async function publishLegacyControl(conn) {
      await conn.execute('INSERT INTO facade_owner_controls VALUES(?,?,?,?)', [
        pairing,
        1,
        digest,
        canonicalJson(signed),
      ]);
      await conn.execute('INSERT INTO facade_owner_activation VALUES(?,?,?)', [
        pairing,
        1,
        digest,
      ]);
      return await appendRecord(conn, node.context.node, {
        source: 'home',
        incarnation: pairing,
        stream: 'owner-control',
        type: 'owner-control',
        version: 1,
        operationId: `owner-control:${pairing}:1`,
        payload: signed,
      });
    });
    const retried = await f.receive().catch(function legacyRetryFailure(cause) {
      throw new Error('legacy control retry must finish tenant activation', {
        cause,
      });
    });
    assertEquals(retried, record);
    assertEquals(
      (await db.tx(tenantAuthority))?.edgeIncarnation,
      node.incarnation,
    );
    await (await f.owner()).apply(await f.journal(), retried);
    await f.reopen();
    assertEquals(await f.emit(), record);
  } finally {
    f.home.tenant = open;
    await f.close();
  }
});

Deno.test('home does not publish an owner control that its tenant would refuse', async function testLegacyWriterReenrollmentAdmission() {
  const f = await fixture();
  try {
    const old = await f.receive();
    await (await f.owner()).apply(await f.journal(), old);
    await f.reenroll(true);
    const fresh = await f.receive();
    const owner = await f.owner();
    assertEquals(await owner.apply(await f.journal(), fresh), true);
    const [, successor] = (await owner.ready()).nodes;
    assert(successor.lane.last !== undefined);
    const tenant = await f.home.tenant(f.tenant.serverName);
    const held = await tenant.tx(tenantAuthority);
    assertEquals(held?.edgeIncarnation, successor.incarnation);

    await f.reenroll('legacy');
    const grant = await f.pairings().active();
    const journal = new Journal(await f.home.server(), LINK_SUPPORTED);
    const legacyStream = {
      source: 'home',
      incarnation: grant.body.transcript.body.context.id,
      stream: 'owner-control',
    };
    await assertRejects(f.emit, MatrixError, 'operation owner unavailable');
    assertEquals(
      (await journal.heads('edge_a', 'out', legacyStream)).received.sequence,
      0,
      'a control rejected by the tenant must not enter the outbound stream',
    );
    assertEquals(await tenant.tx(tenantAuthority), held);

    await f.reenroll(true);
    const accepted = await f.receive();
    const replacement = await f.owner();
    assertEquals(await replacement.apply(await f.journal(), accepted), true);
    const active = await replacement.ready();
    assertEquals(active.pairing, accepted.incarnation);
    assertEquals(
      (await tenant.tx(tenantAuthority))?.edgeIncarnation,
      active.nodes[1].incarnation,
    );
  } finally {
    await f.close();
  }
});

Deno.test('tenant authority admits an exact retry or a proved same-slot home replacement', function testAcceptsTenantAuthority() {
  const held = {
    node: 'home',
    incarnation: 'home-incarnation',
    homeIncarnation: 'home-incarnation',
    edgeNode: 'edge_a',
    edgeIncarnation: 'old',
  };
  const next = { ...held, edgeIncarnation: 'new' };
  const retired = new Set(['old']);
  assert(acceptsTenantAuthority(null, held));
  assert(acceptsTenantAuthority(held, { ...held }));
  assert(!acceptsTenantAuthority(held, next));
  assert(!acceptsTenantAuthority(held, next, new Set(['unrelated'])));
  assert(acceptsTenantAuthority(held, next, retired));
  assert(!acceptsTenantAuthority(held, { ...next, edgeNode: 'b' }, retired));
  assert(!acceptsTenantAuthority(held, { ...next, node: 'edge_a' }, retired));
  assert(!acceptsTenantAuthority(held, { ...next, incarnation: 'h' }, retired));
  assert(
    !acceptsTenantAuthority(held, { ...next, homeIncarnation: 'h' }, retired),
  );
});

Deno.test('fresh facade wire issuance never reuses an unreplicated predecessor ID', async function testFreshFacadeWireIssuance() {
  const f = await fixture();
  try {
    const issue = async function issueWire(operation: string) {
      const record = await f.receive();
      const owner = await f.owner();
      await owner.apply(await f.journal(), record);
      const [, author] = (await owner.ready()).nodes;
      const tenant = await f.edge().tenant('logical.test');
      return await tenant.tx(async (conn) => {
        // Same unchanged complete home account floor at both facades: the
        // predecessor's private publication has not been sent to home.
        await installDeviceStreamFloor(conn, 'alice', 0);
        const wire = await allocateDeviceWire(conn, 'alice', 0);
        assert(wire && wire !== 'held');
        await retainDeviceWire(
          conn,
          'alice',
          operation,
          author.node,
          author.incarnation,
          wire,
        );
        return { wire, incarnation: author.incarnation, record };
      });
    };
    const old = await issue('old-operation');
    await f.reenroll(true);
    const fresh = await issue('fresh-operation');
    assert(old.incarnation !== fresh.incarnation);
    await f.reopen();
    assertEquals(
      await f.emit(),
      fresh.record,
      'enrollment retry changed ID range',
    );
    assert(
      fresh.wire.streamId !== old.wire.streamId,
      'fresh facade wire issuance reused the predecessor stream ID',
    );
    const home = await f.home.tenant('logical.test');
    const lane = (await (await f.owner()).ready()).nodes[1].lane;
    assert(lane.last !== undefined);
    assertEquals(fresh.wire.streamId, lane.offset);
    assertEquals(
      await home.tx((conn) =>
        allocateDeviceWire(conn, 'alice', lane.offset - 1)
      ),
      {
        streamId: lane.last + 2,
        prevIds: [],
      },
    );
    await f.reenroll();
    const sameStore = await f.receive();
    const owner = await f.owner();
    await owner.apply(await f.journal(), sameStore);
    assertEquals((await owner.ready()).nodes[1].lane, lane);
  } finally {
    await f.close();
  }
});

Deno.test('a restored bounded lane holds reset notifications and cannot reuse its tail', async function testRestoredBoundedLane() {
  const f = await fixture();
  try {
    await f.emit();
    await f.reenroll(true);
    const record = await f.receive();
    const owner = await f.owner();
    await owner.apply(await f.journal(), record);
    const edge = f.edge();
    const db = await edge.tenant(f.tenant.serverName);
    const tenant = await enrolledTenant(
      edge,
      f.pairings(),
      f.tenant.serverName,
      'edge_a',
    );
    await tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
    await db.tx(async (conn) => {
      await installDeviceStreamFloor(conn, 'alice', 0);
      await installDeviceStreamFloor(conn, 'later', 0);
      assert(await allocateDeviceWire(conn, 'later', 0) !== 'held');
    });
    const report = await db.tx(rebaseRestoredDeviceStreams).catch(
      function rejectedRestore(cause) {
        throw new Error(
          'bounded restore must retain the reset without issuing a wire',
          { cause },
        );
      },
    );
    assertEquals(report.users, 1);
    await f.reopen();
    const reopened = await f.edge().tenant(f.tenant.serverName);
    assertEquals(
      await reopened.tx((conn) => allocateDeviceWire(conn, 'later', 0)),
      'held',
    );
    const [reset] = await reopened.query(
      "SELECT stream_id,payload FROM e2ee_changes WHERE localpart='alice'",
    );
    assertEquals(reset.stream_id, 0);
    assertEquals(JSON.parse(String(reset.payload)), {
      kind: 'restore_reset',
      device_id: '',
      deleted: true,
      wirePending: true,
    });
  } finally {
    await f.close();
  }
});

Deno.test('fresh wire reservation survives signing failure and retirement', async function testBurnUnpublishedDeviceWireRange() {
  const f = await fixture();
  try {
    await f.emit();
    await f.reenroll(true);
    const signer = f.tenant.signer;
    const original = signer.call(f.tenant);
    const rollback = new Error('stop before publishing owner control');
    f.tenant.signer = () => ({
      ...original,
      sign: () => Promise.reject(rollback),
    });
    try {
      await assertRejects(f.emit, Error, rollback.message);
    } finally {
      f.tenant.signer = signer;
    }
    const home = await f.home.tenant('logical.test');
    const [burned] = await home.query(
      'SELECT first_id,last_id FROM device_wire_ranges',
    );
    assert(burned, 'the range must be durable before signing');
    await f.reenroll(true);
    const record = await f.receive();
    const owner = await f.owner();
    await owner.apply(await f.journal(), record);
    const successor = (await owner.ready()).nodes[1].lane;
    assert(successor.offset > Number(burned.last_id));
    assertEquals(
      await home.tx((conn) =>
        allocateDeviceWire(conn, 'alice', Number(burned.first_id) - 1)
      ),
      {
        streamId: successor.last! + 2,
        prevIds: [],
      },
    );
  } finally {
    await f.close();
  }
});

Deno.test('federation device checkpoints track the active frontier and key query survives exhausted wire IDs', async function testFederationDeviceCheckpoint() {
  setConfigForTests({ server: { name: 'logical.test' } });
  let http: Awaited<ReturnType<typeof startHttp>> | undefined;
  try {
    http = await startHttp();
    const f = await fixture(http.app);
    try {
      await f.emit();
      const { user_id: user } = await http.registerTestUser('alice', 'pw');
      const pair = await generateSigningKeypair() as CryptoKeyPair;
      const id = b64encodeStd(await exportPublicKeyRaw(pair.publicKey));
      await loginUser(f.tenant, {
        localpart: 'alice',
        password: 'pw',
        deviceId: id,
        refresh: false,
      });
      const device = await deviceIdentity(f.tenant, 'alice', id);
      assert(device);
      await f.tenant.tx(async function uploadTestDevice(tx) {
        const keys = await signJson(
          {
            user_id: user,
            device_id: id,
            algorithms: [],
            keys: { ['ed25519:' + id]: id },
          },
          user,
          'ed25519:' + id,
          pair.privateKey,
        );
        await tx.e2ee.upload(
          device,
          validateUpload({ device_keys: keys }, user, id, config().e2ee),
        );
      });
      const fed = fedCaller(http.matrix, await remoteServer());
      const devices = () =>
        fed(
          'GET',
          '/_matrix/federation/v1/user/devices/' + encodeURIComponent(user),
        );
      const rename = (name: string) =>
        updateDeviceName(f.tenant, 'alice', id, name);
      await rename('A');
      const a = await devices();
      assertEquals(a.status, 200);
      assertEquals(await devices(), a);
      await rename('B');
      const b = await devices();
      assertEquals(b.status, 200);
      await rename('A');
      const back = await devices();
      assertEquals(back.status, 200);
      assertEquals(back.body.devices, a.body.devices);
      assertEquals(
        new Set([a.body.stream_id, b.body.stream_id, back.body.stream_id]).size,
        3,
      );
      const db = await f.home.tenant('logical.test');
      await db.execute(
        'UPDATE user_device_stream SET value=? WHERE localpart=?',
        [Number.MAX_SAFE_INTEGER, 'alice'],
      );
      assertEquals(
        await devices(),
        back,
        'the unchanged active checkpoint needs no new ID',
      );
      await rename('C');
      assertEquals((await devices()).status, 503);
      const query = await fed(
        'POST',
        '/_matrix/federation/v1/user/keys/query',
        { device_keys: { [user]: [] } },
      );
      assertEquals(query.status, 200);
      const keys = query.body.device_keys as Record<
        string,
        Record<string, { unsigned: { device_display_name: string } }>
      >;
      assertEquals(keys[user][id].unsigned.device_display_name, 'C');
      const [held] = await db.query(
        "SELECT payload FROM e2ee_changes WHERE localpart=? AND stream_id=0 AND json_extract(payload,'$.wirePending')=1 ORDER BY pos DESC LIMIT 1",
        ['alice'],
      );
      assertEquals(JSON.parse(String(held.payload)).device_display_name, 'C');
    } finally {
      await f.close();
    }
  } finally {
    try {
      await http?.close();
    } finally {
      setConfigForTests({});
    }
  }
});

Deno.test('revocation at the journal completion transaction cannot ACK installed ownership authority', async () => {
  const f = await fixture();
  try {
    const record = await f.emit();
    const server = await f.edge().server();
    const tenant = await f.edge().tenant('logical.test');
    let armed = false;
    const journal = new Journal({
      ...server,
      tx: async (fn, options) => {
        if (armed) {
          armed = false;
          await server.execute(
            "UPDATE facade_pairings SET state='revoked' WHERE id=?",
            [record.incarnation],
          );
        }
        return await server.tx(fn, options);
      },
    }, LINK_SUPPORTED);
    await journal.receive('home', [record]);
    const owner = new OwnerControls(
      server,
      {
        ...tenant,
        tx: async (fn, options) => {
          const result = await tenant.tx(fn, options);
          armed = true;
          return result;
        },
      },
      f.pairings(),
      f.node,
    );
    await assertRejects(
      () => owner.apply(journal, record),
      LinkError,
      'grant changed',
    );
    assertEquals(
      (await journal.heads('home', 'in', record)).applied.sequence,
      0,
    );
  } finally {
    await f.close();
  }
});
