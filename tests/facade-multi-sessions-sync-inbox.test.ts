import { assert, assertEquals, assertRejects } from '@std/assert';
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import { publishPeerRoster } from '#engine/facade/control.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { DomainOperations } from '#engine/facade/domain.ts';
import { Journal } from '#engine/facade/journal.ts';
import { exportOwnerControl, OwnerControls } from '#engine/facade/ownership.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import {
  EMPTY_CUT,
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  type SignedPeerRoster,
} from '#engine/facade/protocol.ts';
import {
  captureDeviceCreationOffers,
  captureSessionBindings,
} from '#engine/facade/roaming.ts';
import { signWithSigner } from '#engine/federation/keys.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { serverSchema } from '#engine/server/schema.ts';
import {
  b64decode,
  b64encode,
  b64encodeStd,
  exportPublicKeyRaw,
  generateSigningKeypair,
} from '#engine/signing-primitives.js';
import type { Database } from '#engine/store/db.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import {
  consumeRefreshToken,
  hashToken,
  issueRefreshToken,
  issueToken,
  lookupToken,
} from '#engine/tenant/auth.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { installDeviceStreamFloor } from '#engine/tenant/device-stream.ts';
import { bindRole } from '#engine/facade/role.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import {
  parsePortableToken,
  signPortableToken,
  verifyPortableToken,
} from '#engine/tenant/portable-tokens.ts';
import {
  applyRoamingAccess,
  roamingAccessByHash,
} from '#engine/tenant/roaming-access.ts';
import {
  captureSessionAuthority,
  installSessionAuthority,
  recordLogoutBarrier,
  recordRevocation,
  tenantAuthority,
} from '#engine/tenant/session-authority.ts';
import { insertMessage } from '#engine/tenant/todevice.ts';
import { parsePosition, parseStreamToken } from '#engine/client/tokens.ts';
import {
  type RoamingHttp,
  type Side,
  withRoamingHttp,
} from './support/roaming-http.ts';

const SERVER = 'logical.test';

function settings(dir: string) {
  return {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
}

async function saveRoster(db: Database, signed: SignedPeerRoster) {
  const { signatures, ...roster } = signed;
  await db.tx((conn) =>
    conn.execute(
      `INSERT INTO facade_peer_roster(singleton,revision,roster_json,signature,updated_ms)
       VALUES(1,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET
         revision=excluded.revision,roster_json=excluded.roster_json,
         signature=excluded.signature,updated_ms=excluded.updated_ms`,
      [
        roster.revision,
        canonicalJson(roster),
        signatures[roster.server][roster.homeKeyId],
        Date.now(),
      ],
    )
  );
}

async function enableSecondFacade(f: RoamingHttp) {
  const db = f.home.server;
  const actual = await publishPeerRoster(db, f.home.tenant.signer());
  const augmented = {
    ...actual,
    peers: [
      ...actual.peers,
      {
        ...actual.peers[0],
        node: 'edge_b',
        pairing: crypto.randomUUID(),
        incarnation: crypto.randomUUID(),
        url: 'https://edge_b.test',
        pin: 'c'.repeat(64),
      },
    ],
    signatures: {},
  };
  await signWithSigner(
    augmented as unknown as Record<string, unknown>,
    f.home.tenant.signer(),
  );
  const signed = augmented as SignedPeerRoster;
  await saveRoster(db, signed);
  await saveRoster(f.edge.server, signed);
  return signed;
}

async function enableSecondAuthorityPeer(f: RoamingHttp) {
  for (const store of [f.home.store, f.edge.store]) {
    const db = await store.tenant(SERVER);
    await db.tx(async (conn) => {
      const identity = await tenantAuthority(conn);
      assert(identity);
      await conn.execute(
        'INSERT INTO tenant_authority_peers VALUES(?,?) ON CONFLICT DO NOTHING',
        [identity.edgeNode, identity.edgeIncarnation],
      );
      await conn.execute(
        'INSERT INTO tenant_authority_peers VALUES(?,?) ON CONFLICT DO NOTHING',
        ['edge_b', 'edge-b-incarnation'],
      );
    });
  }
}

async function login(f: RoamingHttp, side: Side, device: string) {
  const staged = f.waitForStage(side);
  const reply = f.login(side, device, true);
  await Promise.race([staged, reply]);
  await f.transfer(side);
  const result = await reply;
  assertEquals(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function bindPublication(f: RoamingHttp) {
  await bindRole(f.home.store, { role: 'home', server: SERVER, node: '' });
  await bindRole(f.edge.store, {
    role: 'facade',
    server: SERVER,
    node: f.pair.node.node,
  });
}

async function bootstrapDomain(f: RoamingHttp) {
  const owner = new DomainOperations(
    f.edge.store,
    f.edge.tenant,
    f.pair.fp,
    f.pair.node,
  );
  for (
    const domain of await new DomainOperations(
      f.home.store,
      f.home.tenant,
      f.pair.hp,
    ).bootstrap('alice', f.pair.pairing, 2)
  ) {
    await f.pair.client.push(domain, [domain], EMPTY_CUT);
    await owner.apply(f.pair.fj, domain);
  }
}

async function unknownToken(operation: Promise<unknown>) {
  try {
    assertEquals(await operation, null);
  } catch (error) {
    assert(error instanceof MatrixError);
    assertEquals([error.status, error.errcode], [401, 'M_UNKNOWN_TOKEN']);
  }
}

Deno.test('portable tokens verify canonical claims, issuing peer key and unique issuance IDs', async () => {
  const home = await generateSigningKeypair() as CryptoKeyPair;
  const a = await generateSigningKeypair() as CryptoKeyPair;
  const b = await generateSigningKeypair() as CryptoKeyPair;
  const signer = (pair: CryptoKeyPair, keyId: string, server = SERVER) => ({
    serverName: server,
    keyId,
    sign: async (canonical: string) =>
      b64encodeStd(
        new Uint8Array(
          await crypto.subtle.sign(
            'Ed25519',
            pair.privateKey,
            new TextEncoder().encode(canonical),
          ),
        ),
      ),
  });
  const publicKey = async (pair: CryptoKeyPair) =>
    b64encodeStd(await exportPublicKeyRaw(pair.publicKey));
  const roster = {
    version: 1 as const,
    server: SERVER,
    revision: 1,
    homeKeyId: 'ed25519:home',
    peers: [
      {
        node: 'edge_a',
        pairing: 'a',
        incarnation: 'a1',
        url: 'https://edge_a.test',
        pin: 'a'.repeat(64),
        signingKeyId: 'ed25519:a',
        signingPublicKey: await publicKey(a),
      },
      {
        node: 'edge_b',
        pairing: 'b',
        incarnation: 'b1',
        url: 'https://edge_b.test',
        pin: 'b'.repeat(64),
        signingKeyId: 'ed25519:b',
        signingPublicKey: await publicKey(b),
      },
    ],
  };
  const options = {
    server: SERVER,
    kind: 'access' as const,
    roster,
    home: { keyId: 'ed25519:home', publicKey: await publicKey(home) },
    now: 500,
  };
  const claims = {
    kind: 'access' as const,
    node: 'edge_a',
    localpart: 'alice',
    deviceId: 'PHONE',
    issuedAt: 100,
    expiresAt: 1000,
  };
  const token = await signPortableToken(signer(a, 'ed25519:a'), claims);
  const sameMillisecond = await signPortableToken(
    signer(a, 'ed25519:a'),
    claims,
  );
  assert(token.startsWith('cm1.'));
  assert(token !== sameMillisecond);
  assert(
    parsePortableToken(token)?.jti !== parsePortableToken(sameMillisecond)?.jti,
  );
  assert(await hashToken(token) !== await hashToken(sameMillisecond));
  assertEquals((await verifyPortableToken(token, options))?.node, 'edge_a');
  assertEquals(parsePortableToken(token)?.localpart, 'alice');
  assertEquals(
    await verifyPortableToken(token, { ...options, server: 'other.test' }),
    null,
  );
  assertEquals(
    await verifyPortableToken(token, { ...options, kind: 'refresh' }),
    null,
  );
  assertEquals(
    await verifyPortableToken(token, { ...options, now: 1000 }),
    null,
  );
  assertEquals(
    await verifyPortableToken(token, {
      ...options,
      roster: { ...roster, peers: [roster.peers[1]] },
    }),
    null,
  );
  const wrongServer = await signPortableToken(
    signer(a, 'ed25519:a', 'other.test'),
    {
      kind: 'access',
      node: 'edge_a',
      localpart: 'alice',
      deviceId: 'PHONE',
      issuedAt: 100,
      expiresAt: null,
    },
  );
  assertEquals(await verifyPortableToken(wrongServer, options), null);
  const parts = token.split('.');
  parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  assertEquals(await verifyPortableToken(parts.join('.'), options), null);
  const payload = new TextDecoder().decode(b64decode(token.split('.')[1]));
  const noncanonical = token.split('.');
  noncanonical[1] = b64encode(
    new TextEncoder().encode(payload.replace('{', '{ ')),
  );
  assertEquals(
    await verifyPortableToken(noncanonical.join('.'), options),
    null,
    'alternate JSON spellings must not bypass exact-hash revocation',
  );
});

type Edge = {
  name: string;
  store: Store;
  db: Database;
  tenantDb: Database;
  tenant: Awaited<ReturnType<typeof openTenant>>;
  node: Awaited<ReturnType<typeof initializeNode>>;
  pairings: Pairings;
  bundle: { id: string; revision?: number };
  journal: Journal;
};

async function cluster() {
  const dir = await Deno.makeTempDir({ prefix: 'facade-multi-session-' });
  const open = (name: string) =>
    openStore(settings(dir + '/' + name), {
      schemas: { server: serverSchema, tenant: tenantSchema },
    });
  const home = await open('home');
  const homeTenant = await openTenant(home, SERVER, { create: true });
  const homeDb = await home.server();
  const hp = new Pairings(
    homeDb,
    homeTenant.signer(),
    homeTenant.publicB64,
    'a'.repeat(64),
  );
  const edges: Edge[] = [];
  for (const name of ['edge_a', 'edge_b']) {
    const store = await open(name);
    const db = await store.server();
    const node = await initializeNode(db, SERVER, name);
    const pairings = new Pairings(
      db,
      node.signer(),
      node.publicKey,
      name === 'edge_a' ? 'b'.repeat(64) : 'c'.repeat(64),
      node,
    );
    const bundle = await hp.create({
      node: name,
      url: `https://${name}.test`,
      facadePin: name === 'edge_a' ? 'b'.repeat(64) : 'c'.repeat(64),
      expires: Date.now() + 60_000,
      required: [...LINK_CAPABILITIES],
    });
    await pairings.accept(bundle);
    const grant = await hp.grant(
      bundle.id,
      await pairings.challenge(bundle.id, bundle.secret, 'a'.repeat(64)),
    );
    await hp.confirm(
      bundle.id,
      await pairings.complete(bundle.id, grant, 'a'.repeat(64)),
    );
    const tenant = await enrolledTenant(store, pairings, SERVER, name);
    const tenantDb = await store.tenant(SERVER);
    edges.push({
      name,
      store,
      db,
      tenantDb,
      tenant,
      node,
      pairings,
      bundle,
      journal: new Journal(db, LINK_SUPPORTED),
    });
    if (edges.length === 1) {
      const initial = await exportOwnerControl(home, homeTenant, hp, bundle.id);
      await edges[0].journal.receive('home', [initial]);
      const owners = new OwnerControls(db, tenantDb, pairings, node);
      assert(await owners.apply(edges[0].journal, initial));
    }
  }
  for (const edge of edges) {
    const owners = new OwnerControls(
      edge.db,
      await edge.store.tenant(SERVER),
      edge.pairings,
      edge.node,
    );
    const control = await exportOwnerControl(
      home,
      homeTenant,
      hp,
      edge.bundle.id,
    );
    await edge.journal.receive('home', [control]);
    assert(await owners.apply(edge.journal, control));
  }
  const roster = await publishPeerRoster(homeDb, homeTenant.signer());
  for (const edge of edges) await saveRoster(edge.db, roster);
  let aDead = false;
  return {
    home,
    homeTenant,
    homeDb,
    edges,
    async killA() {
      aDead = true;
      await edges[0].store.close();
    },
    async close() {
      if (!aDead) await edges[0].store.close();
      await edges[1].store.close();
      await home.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

type Cluster = Awaited<ReturnType<typeof cluster>>;

async function replicateA(
  c: Cluster,
  sessions: boolean,
  localpart = 'alice',
  receiver?: Database,
) {
  const [a, b] = c.edges;
  const target = receiver ?? b.tenantDb;
  const identity = await a.tenantDb.tx((conn) => tenantAuthority(conn));
  assert(identity);
  const [control] = await b.tenantDb.tx((conn) =>
    conn.query(
      'SELECT a.revision,signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
      [b.bundle.id],
    )
  );
  assert(control);
  const binding = {
    server: SERVER,
    // The receiving facade's local Home pairing scopes the replicated cut;
    // its source remains Facade A in the multi-edge authority roster.
    pairing: b.bundle.id,
    grantRevision: Number(
      (JSON.parse(String(control.signed_json)) as {
        body: { grantRevision: number };
      }).body.grantRevision,
    ),
    ownerRevision: Number(control.revision),
    localpart,
    source: a.name,
    incarnation: a.node.incarnation,
  };
  const authority = await a.tenantDb.tx((conn) =>
    captureSessionAuthority(conn, localpart)
  );
  const devices = await a.tenantDb.tx((conn) =>
    captureDeviceCreationOffers(conn, binding)
  );
  const bindings = sessions
    ? await a.tenantDb.tx((conn) => captureSessionBindings(conn, binding))
    : [];
  const applied = await target.tx((conn) =>
    applyRoamingAccess(conn, binding, {
      authority: {
        facts: sessions
          ? authority.facts
          : authority.facts.filter((fact) => fact.kind === 'device'),
        uses: [],
        seals: [],
      },
      devices,
      sessions: bindings,
    })
  );
  if (sessions) {
    await target.tx((conn) =>
      installSessionAuthority(conn, localpart, authority)
    );
  }
  return applied;
}

Deno.test('Facade B admits replicated portable session authority without a roaming access row', async () => {
  const c = await cluster();
  try {
    const [a, b] = c.edges;
    for (const edge of [a, b]) {
      await edge.tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
      await edge.tenantDb.tx((conn) =>
        installDeviceStreamFloor(conn, 'alice', 0)
      );
    }
    const token = await issueToken(a.tenant, 'alice', 'PHONE');
    await replicateA(c, false);
    const authority = await a.tenantDb.tx((conn) =>
      captureSessionAuthority(conn, 'alice')
    );
    await b.tenantDb.tx((conn) =>
      installSessionAuthority(conn, 'alice', authority)
    );
    assertEquals(
      await b.tenantDb.query(
        'SELECT * FROM roaming_access_tokens WHERE digest=?',
        [await hashToken(token)],
      ),
      [],
    );
    const info = await lookupToken(b.tenant, token);
    assertEquals(info?.user_id, '@alice:logical.test');
    assertEquals(info?.device_id, 'PHONE');
    assertEquals(info?.portableToken?.node, 'edge_a');
  } finally {
    await c.close();
  }
});

Deno.test('Facade B peer-verifies Facade A access tokens and honors every local terminal fact', async () => {
  const c = await cluster();
  try {
    const [a, b] = c.edges;
    for (const edge of [a, b]) {
      for (const localpart of ['alice', 'bob']) {
        await edge.tenant.tx((tx) => tx.users.insert(localpart, localpart));
        await edge.tenantDb.tx((conn) =>
          installDeviceStreamFloor(conn, localpart, 0)
        );
      }
    }
    const revoked = await issueToken(a.tenant, 'alice', 'REVOKED');
    const deleted = await issueToken(a.tenant, 'alice', 'DELETED');
    const barriered = await issueToken(a.tenant, 'alice', 'BARRIERED');
    const deactivated = await issueToken(a.tenant, 'bob', 'DEACTIVATED');
    for (const token of [revoked, deleted, barriered, deactivated]) {
      assert(token.startsWith('cm1.'));
      assertEquals(parsePortableToken(token)?.node, 'edge_a');
    }
    await replicateA(c, false);
    await replicateA(c, false, 'bob');
    for (
      const [token, deviceId] of [
        [revoked, 'REVOKED'],
        [deleted, 'DELETED'],
        [barriered, 'BARRIERED'],
      ] as const
    ) {
      const info = await lookupToken(b.tenant, token);
      assertEquals(info?.user_id, '@alice:logical.test');
      assertEquals(info?.device_id, deviceId);
      assertEquals(info?.portableToken?.node, 'edge_a');
    }
    await b.tenantDb.tx(async (conn) =>
      await recordRevocation(conn, await hashToken(revoked), 'alice')
    );
    await unknownToken(lookupToken(b.tenant, revoked));
    await b.tenant.tx((tx) => tx.devices.delete('DELETED', 'alice'));
    await unknownToken(lookupToken(b.tenant, deleted));
    await b.tenantDb.tx((conn) => recordLogoutBarrier(conn, 'alice'));
    await unknownToken(lookupToken(b.tenant, barriered));
    const beforeDeactivation = await lookupToken(b.tenant, deactivated);
    assertEquals(beforeDeactivation?.user_id, '@bob:logical.test');
    assertEquals(beforeDeactivation?.device_id, 'DEACTIVATED');
    await b.tenant.tx((tx) => tx.users.deactivate('bob', SERVER));
    await unknownToken(lookupToken(b.tenant, deactivated));
  } finally {
    await c.close();
  }
});

Deno.test('Facade B rotates a replicated Facade A refresh token after Facade A dies and rejects its spent replay', async () => {
  const c = await cluster();
  try {
    const [a, b] = c.edges;
    for (const edge of [a, b]) {
      await edge.tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
      await edge.tenantDb.tx((conn) =>
        installDeviceStreamFloor(conn, 'alice', 0)
      );
    }
    const access = await issueToken(a.tenant, 'alice', 'PHONE');
    const refresh = await issueRefreshToken(a.tenant, 'alice', 'PHONE', access);
    assertEquals(parsePortableToken(refresh)?.kind, 'refresh');
    const applied = await replicateA(c, true);
    assert(
      applied.accepted.includes(await hashToken(access)),
      JSON.stringify(applied),
    );
    const roaming = await b.tenantDb.tx(async (conn) =>
      await roamingAccessByHash(conn, await hashToken(access))
    );
    assert(roaming, JSON.stringify(roaming));
    await c.killA();

    const rotated = await consumeRefreshToken(b.tenant, refresh);
    assert(rotated.accessToken.startsWith('cm1.'));
    assert(rotated.refreshToken.startsWith('cm1.'));
    assertEquals(parsePortableToken(rotated.accessToken)?.node, 'edge_b');
    assertEquals(parsePortableToken(rotated.refreshToken)?.node, 'edge_b');
    assertEquals(
      (await lookupToken(b.tenant, rotated.accessToken))?.device_id,
      'PHONE',
    );
    await assertRejects(
      () => consumeRefreshToken(b.tenant, refresh),
      MatrixError,
      'session authority revoked',
    );
  } finally {
    await c.close();
  }
});

Deno.test('Home and Facade B converge concurrent foreign refresh rotations in either import order', async () => {
  const c = await cluster();
  try {
    const [a, b] = c.edges;
    const homeDb = await c.home.tenant(SERVER);
    for (
      const [tenant, db] of [
        [c.homeTenant, homeDb],
        [a.tenant, a.tenantDb],
        [b.tenant, b.tenantDb],
      ] as const
    ) {
      await tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
      await db.tx(async (conn) => {
        await installDeviceStreamFloor(conn, 'alice', 0);
        for (const edge of [a, b]) {
          await conn.execute(
            'INSERT INTO tenant_authority_peers VALUES(?,?) ON CONFLICT DO NOTHING',
            [edge.name, edge.node.incarnation],
          );
        }
      });
    }
    const access = await issueToken(a.tenant, 'alice', 'PHONE');
    const refresh = await issueRefreshToken(a.tenant, 'alice', 'PHONE', access);
    const { facts } = await a.tenantDb.tx((conn) =>
      captureSessionAuthority(conn, 'alice')
    );
    await replicateA(c, true, 'alice', homeDb);
    await replicateA(c, true);

    const [homeRotation, bRotation] = await Promise.all([
      consumeRefreshToken(c.homeTenant, refresh),
      consumeRefreshToken(b.tenant, refresh),
    ]);
    assert(homeRotation.refreshToken !== bRotation.refreshToken);
    const refreshHash = await hashToken(refresh);
    const rotationView = async (db: Database) => {
      const view = await db.tx((conn) =>
        captureSessionAuthority(conn, 'alice')
      );
      const session = view.sessions.find((row) => row.hash === refreshHash);
      assert(session);
      return { facts, sessions: [session] };
    };
    const homeView = await rotationView(homeDb);
    const bView = await rotationView(b.tenantDb);
    const homeSuccessor = homeView.sessions[0];
    const bSuccessor = bView.sessions[0];
    assert(homeSuccessor.nextHash && bSuccessor.nextHash);
    assert(homeSuccessor.nextHash !== bSuccessor.nextHash);
    assertEquals(homeSuccessor.revision, bSuccessor.revision);

    await homeDb.tx((conn) => installSessionAuthority(conn, 'alice', bView));
    await b.tenantDb.tx((conn) =>
      installSessionAuthority(conn, 'alice', homeView)
    );
    const expected =
      canonicalJson([homeSuccessor.nextHash, homeSuccessor.accessHash]) <=
          canonicalJson([bSuccessor.nextHash, bSuccessor.accessHash])
        ? homeSuccessor
        : bSuccessor;
    const converged = async (db: Database) =>
      (await db.tx((conn) => captureSessionAuthority(conn, 'alice')))
        .sessions.find((row) => row.hash === refreshHash);
    assertEquals(await converged(homeDb), expected);
    assertEquals(await converged(b.tenantDb), expected);
  } finally {
    await c.close();
  }
});

Deno.test('classic sync turns a foreign sibling position into a gap only in a multi-facade roster', async () => {
  await withRoamingHttp(async (f) => {
    await bindPublication(f);
    const body = await login(f, 'home', 'SYNC');
    await bootstrapDomain(f);
    const token = String(body.access_token);
    assert(!token.startsWith('cm1.'), 'single-facade tokens stay opaque');
    const initial = await f.call('home', 'sync?set_presence=offline', token);
    assertEquals(initial.status, 200, JSON.stringify(initial.body));
    const since = String(initial.body.next_batch);
    const foreign = `sync?set_presence=offline&since=${
      encodeURIComponent(since)
    }`;
    const strict = await f.call('edge', foreign, token);
    assertEquals([strict.status, strict.body.errcode], [400, 'M_UNKNOWN_POS']);

    await enableSecondFacade(f);
    const recovered = await f.call('edge', foreign, token);
    assertEquals(recovered.status, 200, JSON.stringify(recovered.body));
    const next = String(recovered.body.next_batch);
    assert(next.length > 0 && next !== since);
    assert(parsePosition(next));
    assertEquals(
      parsePosition(next)!.domain === parsePosition(since)!.domain,
      false,
    );
  }, true);
});

Deno.test('multi-facade inbox delivery uses epoch-free exact receipts instead of the dead owner lease', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPublication(f);
      await f.holdInbox();
      const body = await login(f, 'home', 'KEYS');
      await bootstrapDomain(f);
      const token = String(body.access_token);
      await enableSecondAuthorityPeer(f);
      const identity = await deviceIdentity(f.edge.tenant, 'alice', 'KEYS');
      const window = await f.edge.tenant.roamingInbox!(identity, undefined);
      assert(window);
      assertEquals(window.epoch, null);
      const content = {
        room_id: '!encrypted:logical.test',
        session_id: 'portable-session',
        session_key: 'e2ee-room-key',
      };
      const db = await f.edge.store.tenant(SERVER);
      await db.tx((conn) =>
        insertMessage(conn, identity, 'home', {
          sender: '@alice:logical.test',
          type: 'm.room_key',
          content,
        }, config().e2ee)
      );

      const first = await f.call('edge', 'sync?set_presence=offline', token);
      assertEquals(first.status, 200, JSON.stringify(first.body));
      const delivery = first.body.to_device as {
        events: { content: unknown }[];
      };
      assertEquals(delivery.events.map((event) => event.content), [content]);
      const since = String(first.body.next_batch);
      const receipts = await db.query(
        'SELECT confirmed,targets FROM roaming_inbox_receipts',
      );
      assertEquals(receipts.length, 1);
      assertEquals(receipts[0].confirmed, 0);
      assert(JSON.parse(String(receipts[0].targets)).length === 1);

      const confirmed = await f.call(
        'edge',
        'sync?set_presence=offline&since=' + encodeURIComponent(since),
        token,
      );
      assertEquals(confirmed.status, 200, JSON.stringify(confirmed.body));
      assertEquals(
        (confirmed.body.to_device as { events: unknown[] }).events,
        [],
      );
      assertEquals(await db.query('SELECT * FROM to_device_inbox'), []);
      assertEquals(
        (await db.query('SELECT confirmed FROM roaming_inbox_receipts')).map(
          (row) => row.confirmed,
        ),
        [1],
      );
      assert(parseStreamToken(since));
    },
    true,
    undefined,
    true,
  );
});
