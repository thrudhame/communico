import { assert, assertEquals, assertRejects } from '@std/assert';
import { canonicalJson } from '#engine/canonical.ts';
import { homeKeyDocument } from '#engine/federation/keydoc.ts';
import { FacadeKeys, publishKeyDocument } from '#engine/facade/control.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
  verifyJson,
} from '#engine/signing-primitives.js';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import {
  authorityPublication,
  stableAuthorityEpoch,
} from '#engine/facade/authority-publication.ts';
import { homePublicKeys, Pairings } from '#engine/facade/pairing.ts';
import { LinkError, RESTORE_SEAL_CAPABILITY } from '#engine/facade/protocol.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { historicalServerSchema } from './fixtures/server-schema-history.ts';
import { confirmFixturePairing } from './fixtures/historical-pairing.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import type { Database } from '#engine/store/db.ts';

const homePin = 'a'.repeat(64);
const facadePin = 'b'.repeat(64);
const cfg = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});
async function fixture(seedServer = serverSchema, beforeHomeSign?: () => void) {
  const dir = await Deno.makeTempDir({ prefix: 'facade-pairing-' });
  const open = (name: string, schema = serverSchema) =>
    openStore(cfg(dir + '/' + name), {
      schemas: { server: schema, tenant: tenantSchema },
    });
  let home: Store = await open('home', seedServer);
  let edge: Store = await open('edge', seedServer);
  const tenant = await openTenant(home, 'logical.test', { create: true });
  let node = await initializeNode(
    await edge.server(),
    'logical.test',
    'edge_a',
  );
  const signer = tenant.signer();
  let hp = new Pairings(
    await home.server(),
    {
      ...signer,
      async sign(bytes) {
        beforeHomeSign?.();
        return await signer.sign(bytes);
      },
    },
    tenant.publicB64,
    homePin,
  );
  let fp = new Pairings(
    await edge.server(),
    node.signer(),
    node.publicKey,
    facadePin,
    node,
  );
  async function reopenEdge() {
    await edge.close();
    edge = await open('edge');
    const server = await edge.server();
    node = await initializeNode(server, 'logical.test', 'edge_a');
    fp = new Pairings(
      server,
      node.signer(),
      node.publicKey,
      facadePin,
      node,
    );
  }
  return {
    get hp() {
      return hp;
    },
    get fp() {
      return fp;
    },
    get node() {
      return node;
    },
    edge: () => edge,
    home: () => home,
    create: (expires = Date.now() + 60000) =>
      hp.create({
        node: 'edge_a',
        url: 'https://facade.test',
        facadePin,
        expires,
        required: [{ type: 'control', version: 1 }],
      }),
    reopenEdge,
    async reopen() {
      await home.close();
      home = await open('home');
      await reopenEdge();
      const t = await openTenant(home, 'logical.test');
      hp = new Pairings(await home.server(), t.signer(), t.publicB64, homePin);
    },
    async close() {
      await home.close();
      await edge.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('replacement enrollment waits for a durable signed retirement', async function testIncompleteRetirement() {
  let fail = false;
  const f = await fixture(serverSchema, () => {
    if (fail) throw new Error('signing unavailable');
  });
  try {
    const prior = await f.create();
    fail = true;
    await assertRejects(
      () => f.hp.revoke(prior.id),
      Error,
      'signing unavailable',
    );
    await assertRejects(
      () => f.create(),
      LinkError,
      'awaits signed retirement',
    );
    fail = false;
    await f.hp.revoke(prior.id);
    assert((await f.create()).id !== prior.id);
  } finally {
    await f.close();
  }
});

for (const abandon of [true, false]) {
  Deno.test(`restore revocation: ${abandon ? 'abandoning the bound replacement' : 'explicit revoke without an active replacement'} retires the predecessor`, async function retirePredecessor() {
    const f = await fixture();
    try {
      const old = await f.create();
      await f.fp.accept(old);
      const grant = await f.hp.grant(
        old.id,
        await f.fp.challenge(old.id, old.secret, homePin),
      );
      await f.hp.confirm(old.id, await f.fp.complete(old.id, grant, homePin));
      const revocation = await f.hp.revokeForRestore(old.id);
      const db = await f.home().server();
      const retiredAt = async function retiredAt() {
        return (await homePublicKeys(db, {
          ...old.home,
          server: old.server,
        })).keys.find(({ keyId }) => keyId === f.node.keyId)?.retiredAt;
      };
      assertEquals(await retiredAt(), null);
      const cutoff = 12;
      if (abandon) {
        const replacement = await f.hp.create({
          node: old.node,
          url: old.url,
          facadePin,
          expires: old.expires,
          required: [...old.required, RESTORE_SEAL_CAPABILITY],
        });
        await db.tx(async function bindReplacement(conn) {
          const proof = await f.hp.checkArchiveReplacement(
            conn,
            grant,
            replacement.id,
            true,
          );
          await conn.execute(
            'INSERT INTO facade_restore_bindings(replacement,archive,retired,old_binding) VALUES(?,?,?,?)',
            [
              proof.replacement,
              'c'.repeat(64),
              proof.retired,
              proof.fingerprint,
            ],
          );
        });
        assertEquals(await f.hp.revoke(old.id, 8), revocation);
        assertEquals(await retiredAt(), null);
        await f.hp.revoke(replacement.id, cutoff);
        assertEquals(await retiredAt(), cutoff);
        assertEquals(
          await db.query('SELECT replacement FROM facade_restore_bindings'),
          [],
        );
      } else {
        assertEquals(await f.hp.revoke(old.id, cutoff), revocation);
      }
      assertEquals(await retiredAt(), cutoff);
      assertEquals(await f.hp.revoke(old.id, 14), revocation);
      assertEquals(await retiredAt(), cutoff);
    } finally {
      await f.close();
    }
  });
}

for (const writer of ['complete', 'retire'] as const) {
  Deno.test(`request authority advances once for committed pairing ${writer}`, async function checkPairingPublication() {
    const f = await fixture();
    try {
      const bundle = await f.create();
      await f.fp.accept(bundle);
      const transcript = await f.fp.challenge(
        bundle.id,
        bundle.secret,
        homePin,
      );
      const grant = await f.hp.grant(bundle.id, transcript);
      const publication = authorityPublication(await f.edge().server());
      let write = () => f.fp.complete(bundle.id, grant, homePin).then(() => {});
      if (writer === 'retire') {
        await f.hp.confirm(
          bundle.id,
          await f.fp.complete(bundle.id, grant, homePin),
        );
        const revocation = await f.hp.revoke(bundle.id);
        write = () => f.fp.retire(revocation, homePin);
      }
      const epoch = stableAuthorityEpoch(publication)!;
      await write();
      assertEquals(stableAuthorityEpoch(publication), epoch + 1);
      await write();
      assertEquals(stableAuthorityEpoch(publication), epoch + 1);
    } finally {
      await f.close();
    }
  });
}

Deno.test('enrollment consumes once and replays exact challenge, grant and receipt across reopen', async () => {
  const f = await fixture();
  try {
    const bundle = await f.create();
    await assertRejects(() => f.fp.active(), LinkError, 'not enrolled');
    await f.fp.accept(bundle);
    const transcript = await f.fp.challenge(bundle.id, bundle.secret, homePin);
    await f.reopen();
    assertEquals(
      await f.fp.challenge(bundle.id, bundle.secret, homePin),
      transcript,
    );
    const grant = await f.hp.grant(bundle.id, transcript);
    await f.reopen();
    assertEquals(await f.hp.grant(bundle.id, transcript), grant);
    const receipt = await f.fp.complete(bundle.id, grant, homePin);
    await f.reopen();
    assertEquals(await f.fp.complete(bundle.id, grant, homePin), receipt);
    await f.hp.confirm(bundle.id, receipt);
    await f.hp.confirm(bundle.id, receipt);
    assertEquals(
      (await f.fp.active()).body.transcript.body.incarnation,
      f.node.incarnation,
    );
    assertEquals((await f.hp.status())[0].state, 'paired');
    assertEquals((await f.fp.status())[0].state, 'paired');
    assertEquals(
      await f.edge().tenants(),
      [],
      'enrollment alone cannot provision a Matrix tenant',
    );
    const status = canonicalJson(await f.fp.status());
    assert(!status.includes(bundle.secret));
    assert(!status.includes('private'));
  } finally {
    await f.close();
  }
});

Deno.test('active authority and home admission use one pairing snapshot across retirement', async () => {
  for (const admission of ['active', 'authorizedHome'] as const) {
    const f = await fixture();
    try {
      const bundle = await f.create();
      await f.fp.accept(bundle);
      const transcript = await f.fp.challenge(
        bundle.id,
        bundle.secret,
        homePin,
      );
      const grant = await f.hp.grant(bundle.id, transcript);
      const receipt = await f.fp.complete(bundle.id, grant, homePin);
      await f.hp.confirm(bundle.id, receipt);
      const revocation = await f.hp.revoke(bundle.id);
      const db = await f.edge().server();
      let captured = false;
      const observed = new Proxy(db, {
        get(target, property) {
          if (property === 'query') {
            return async (...args: Parameters<Database['query']>) => {
              const rows = await target.query(...args);
              if (
                !captured &&
                args[0].includes("WHERE side='facade' AND state='paired'")
              ) {
                captured = true;
                await f.fp.retire(revocation, homePin);
              }
              return rows;
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const owner = new Pairings(
        observed,
        f.node.signer(),
        f.node.publicKey,
        facadePin,
        f.node,
      );
      // A read concurrent with retirement may observe the complete earlier cut,
      // never a paired selector combined with a retired row's later revision.
      assertEquals(
        await (admission === 'active'
          ? owner.active()
          : owner.authorizedHome(bundle.id, homePin)),
        grant,
      );
      assert(captured);
      assertEquals((await f.fp.status())[0].state, 'revoked');
      const error = await assertRejects(() => owner.active(), LinkError);
      assertEquals((error as LinkError).code, 'LINK_UNPAIRED');
      await assertRejects(
        () => owner.authorizedHome(bundle.id, homePin),
        LinkError,
      );
      await f.reopen();
      await assertRejects(() => f.fp.active(), LinkError, 'not enrolled');
    } finally {
      await f.close();
    }
  }
});

Deno.test('home key document publishes approved node keys and durable prospective retirement', async () => {
  const f = await fixture();
  const document = async () => {
    const tenant = await openTenant(f.home(), 'logical.test');
    return await homeKeyDocument(
      await f.home().server(),
      tenant.signer(),
      tenant.publicB64,
    );
  };
  try {
    const home = await openTenant(f.home(), 'logical.test');
    const publicKey = await importPublicKeyFromRaw(
      matrixBase64(home.publicB64, 32),
    );
    const initial = await document();
    assertEquals(Object.keys(initial.verify_keys), [home.keyId]);
    const bundle = await f.create();
    assertEquals(Object.keys((await document()).verify_keys), [home.keyId]);
    await f.fp.accept(bundle);
    const transcript = await f.fp.challenge(bundle.id, bundle.secret, homePin);
    const grant = await f.hp.grant(bundle.id, transcript);
    await assertRejects(document, MatrixError, 'not ready');
    const receipt = await f.fp.complete(bundle.id, grant, homePin);
    await f.hp.confirm(bundle.id, receipt);
    const publish = async () =>
      await publishKeyDocument(
        await f.home().server(),
        home.signer(),
        home.publicB64,
        async (_id, doc) =>
          await new FacadeKeys(
            await f.edge().server(),
            f.node.signer(),
            f.node.publicKey,
            f.fp,
          ).cosign(doc),
      );
    await publish();
    const approved = await document();
    assertEquals(approved.verify_keys[f.node.keyId], { key: f.node.publicKey });
    assert(await verifyJson(approved, home.serverName, home.keyId, publicKey));
    assert(!canonicalJson(approved).includes(bundle.secret));
    const retiredAt = Date.now();
    const revocation = await f.hp.revoke(bundle.id, retiredAt);
    await f.reopen();
    assertEquals(await f.hp.revoke(bundle.id, retiredAt + 1000), revocation);
    const retired = await document();
    assertEquals(retired.verify_keys[f.node.keyId], undefined);
    assert(retired.old_verify_keys);
    assertEquals(retired.old_verify_keys[f.node.keyId], {
      key: f.node.publicKey,
      expired_ts: retiredAt,
    });
    assert(await verifyJson(retired, home.serverName, home.keyId, publicKey));
    await f.fp.retire(revocation, homePin);
    const next = await f.create();
    await f.fp.accept(next);
    const nextGrant = await f.hp.grant(
      next.id,
      await f.fp.challenge(next.id, next.secret, homePin),
    );
    await f.hp.confirm(
      next.id,
      await f.fp.complete(next.id, nextGrant, homePin),
    );
    await publish();
    const reauthorized = await document();
    assert(reauthorized.old_verify_keys);
    assertEquals(reauthorized.verify_keys[f.node.keyId], {
      key: f.node.publicKey,
    });
    assertEquals(reauthorized.old_verify_keys[f.node.keyId], undefined);
  } finally {
    await f.close();
  }
});

Deno.test('v28 upgrade retains enrolled authority while adding prospective key retirement', async () => {
  const seedServer = historicalServerSchema(35);
  const f = await fixture(seedServer);
  try {
    // Current enrollment runs only after ordinary facade startup migrates
    // its store. Keep the historic home as the seed for the v28 upgrade below.
    await f.reopenEdge();
    const bundle = await f.create();
    await f.fp.accept(bundle);
    const transcript = await f.fp.challenge(bundle.id, bundle.secret, homePin);
    const grant = await f.hp.grant(bundle.id, transcript);
    const receipt = await f.fp.complete(bundle.id, grant, homePin);
    await assertRejects(() =>
      confirmFixturePairing(
        f.home(),
        seedServer.version,
        f.hp,
        'another-pairing',
        grant,
        receipt,
      )
    );
    await assertRejects(() =>
      confirmFixturePairing(
        f.home(),
        seedServer.version,
        f.hp,
        bundle.id,
        grant,
        {
          ...receipt,
          body: { ...receipt.body, grantHash: 'another-grant' },
        },
      )
    );
    await confirmFixturePairing(
      f.home(),
      seedServer.version,
      f.hp,
      bundle.id,
      grant,
      receipt,
    );
    const server = await f.home().server();
    await server.tx(async (conn) => {
      await conn.exec(
        'DROP TABLE IF EXISTS facade_peer_operations; DROP TABLE IF EXISTS facade_peer_generations; DROP TABLE IF EXISTS facade_authority_generation; DROP TABLE IF EXISTS facade_ingress_peers; DROP TABLE IF EXISTS facade_peer_roster; DROP TABLE facade_egress_routes; DROP TABLE facade_egress; DROP TABLE facade_ingress_collisions; DROP TABLE facade_ingress_children; DROP TABLE facade_ingress; DROP TABLE server_key_decisions; DROP TABLE federation_policy; DROP TABLE facade_scopes; DROP TABLE facade_exports; DROP TABLE facade_key_roster',
      );
      await conn.exec('ALTER TABLE facade_pairings DROP COLUMN retired_ms');
      await conn.execute("UPDATE meta SET v='28' WHERE k='schema_version'");
    }, { mode: 'deferred' });
    await f.reopen();
    const tenant = await openTenant(f.home(), 'logical.test');
    await publishKeyDocument(
      await f.home().server(),
      tenant.signer(),
      tenant.publicB64,
      async (_id, raw) =>
        await new FacadeKeys(
          await f.edge().server(),
          f.node.signer(),
          f.node.publicKey,
          f.fp,
        ).cosign(raw),
    );
    const doc = await homeKeyDocument(
      await f.home().server(),
      tenant.signer(),
      tenant.publicB64,
    );
    assertEquals(doc.verify_keys[f.node.keyId], { key: f.node.publicKey });
    assertEquals((await f.hp.connection(bundle.id)).grant, grant);
    assertEquals(await f.fp.active(), grant);
    assertEquals(
      (await (await f.home().server()).query(
        'SELECT retired_ms FROM facade_pairings',
      ))[0].retired_ms,
      null,
    );
  } finally {
    await f.close();
  }
});

Deno.test('home-only publication cannot pick up an unsigned facade key from a later roster read', async () => {
  const f = await fixture();
  try {
    const bundle = await f.create();
    await f.fp.accept(bundle);
    const transcript = await f.fp.challenge(bundle.id, bundle.secret, homePin);
    const db = await f.home().server();
    const tenant = await openTenant(f.home(), 'logical.test');
    let granted = false;
    const racing: Database = {
      ...db,
      async tx(fn, options) {
        const result = await db.tx(fn, options);
        if (!granted) {
          granted = true;
          await f.hp.grant(bundle.id, transcript);
        }
        return result;
      },
    };
    const doc = await homeKeyDocument(
      racing,
      tenant.signer(),
      tenant.publicB64,
    );
    assertEquals(
      Object.keys(doc.verify_keys).sort(),
      Object.keys(doc.signatures['logical.test']).sort(),
    );
    assertEquals(doc.verify_keys[f.node.keyId], undefined);
  } finally {
    await f.close();
  }
});

Deno.test('concurrent enrollment retries share one challenge and one monotone grant', async () => {
  const f = await fixture();
  try {
    const bundle = await f.create();
    await f.fp.accept(bundle);
    const transcripts = await Promise.all([
      f.fp.challenge(bundle.id, bundle.secret, homePin),
      f.fp.challenge(bundle.id, bundle.secret, homePin),
    ]);
    assertEquals(transcripts[0], transcripts[1]);
    const grants = await Promise.all([
      f.hp.grant(bundle.id, transcripts[0]),
      f.hp.grant(bundle.id, transcripts[1]),
    ]);
    assertEquals(grants[0], grants[1]);
    const receipts = await Promise.all([
      f.fp.complete(bundle.id, grants[0], homePin),
      f.fp.complete(bundle.id, grants[1], homePin),
    ]);
    assertEquals(receipts[0], receipts[1]);
    const data = await (await f.edge().server()).query(
      'SELECT * FROM facade_pairings',
    );
    assert(!canonicalJson(data).includes(bundle.secret));
    assertEquals(
      await (await f.home().server()).query(
        'SELECT revision FROM facade_control',
      ),
      [{ revision: 1 }],
    );
  } finally {
    await f.close();
  }
});

Deno.test('a new enrollment after retirement cannot revive its older grant or revocation', async () => {
  const f = await fixture();
  try {
    const old = await f.create();
    await f.fp.accept(old);
    const t1 = await f.fp.challenge(old.id, old.secret, homePin);
    const g1 = await f.hp.grant(old.id, t1);
    await f.fp.complete(old.id, g1, homePin);
    const revoked = await f.hp.revoke(old.id);
    await f.fp.retire(revoked, homePin);
    assertEquals(await f.hp.revoke(old.id), revoked);
    const next = await f.create();
    await f.fp.accept(next);
    const t2 = await f.fp.challenge(next.id, next.secret, homePin);
    const g2 = await f.hp.grant(next.id, t2);
    await f.fp.complete(next.id, g2, homePin);
    await f.fp.retire(revoked, homePin);
    assertEquals(await f.fp.active(), g2);
    assert(g2.body.revision > revoked.body.revision);
    await assertRejects(() => f.fp.complete(old.id, g1, homePin), LinkError);
    await assertRejects(() =>
      f.hp.confirm(next.id, {
        body: {
          kind: 'facade-enrollment-receipt',
          pairing: next.id,
          grantHash: 'wrong',
        },
        signature: t2.signature,
      }), LinkError);
  } finally {
    await f.close();
  }
});

Deno.test('restart validates the complete grant against the existing local signer and receipt', async () => {
  const f = await fixture();
  try {
    const bundle = await f.create();
    await f.fp.accept(bundle);
    const transcript = await f.fp.challenge(bundle.id, bundle.secret, homePin);
    const grant = await f.hp.grant(bundle.id, transcript);
    await f.fp.complete(bundle.id, grant, homePin);
    await f.reopen();
    assertEquals(await f.fp.active(), grant);
    const db = await f.edge().server();
    await db.execute('UPDATE facade_pairings SET grant_json=? WHERE id=?', [
      canonicalJson({
        ...grant,
        body: { ...grant.body, revision: grant.body.revision + 1 },
      }),
      bundle.id,
    ]);
    await assertRejects(() => f.fp.active(), LinkError);
    assertEquals(await f.edge().tenants(), []);
    await db.execute(
      'UPDATE facade_pairings SET grant_json=?,receipt_json=NULL WHERE id=?',
      [canonicalJson(grant), bundle.id],
    );
    await assertRejects(() => f.fp.active(), LinkError);
  } finally {
    await f.close();
  }
});

Deno.test('only completed enrollment explicitly provisions the same logical name and node signer', async () => {
  const f = await fixture();
  try {
    await assertRejects(
      () => enrolledTenant(f.edge(), f.fp, 'logical.test', 'edge_a'),
      LinkError,
    );
    assertEquals(await f.edge().tenants(), []);
    const bundle = await f.create();
    await f.fp.accept(bundle);
    const transcript = await f.fp.challenge(bundle.id, bundle.secret, homePin);
    const grant = await f.hp.grant(bundle.id, transcript);
    await f.fp.complete(bundle.id, grant, homePin);
    let tenant = await enrolledTenant(f.edge(), f.fp, 'logical.test', 'edge_a');
    assertEquals(tenant.serverName, 'logical.test');
    assertEquals(tenant.keyId, f.node.keyId);
    assertEquals(tenant.publicB64, f.node.publicKey);
    assertEquals(
      await tenant.signer().sign('proof'),
      await f.node.signer().sign('proof'),
    );
    await f.reopen();
    tenant = await enrolledTenant(f.edge(), f.fp, 'logical.test', 'edge_a');
    assertEquals(tenant.publicB64, f.node.publicKey);
    const db = await f.edge().tenant('logical.test');
    await db.execute("UPDATE tenant SET key_id='wrong'");
    await assertRejects(
      () => enrolledTenant(f.edge(), f.fp, 'logical.test', 'edge_a'),
      Error,
      'identity',
    );
    assertEquals(
      (await db.query('SELECT key_id FROM tenant'))[0].key_id,
      'wrong',
    );
  } finally {
    await f.close();
  }
});

Deno.test('enrollment refuses wrong credentials, pins, node identity, expiry and unsupported protocol', async () => {
  const f = await fixture();
  try {
    const bundle = await f.create();
    for (
      const changes of [
        { node: 'edge_b' },
        { server: 'other.test' },
        { facadePin: homePin },
        { expires: Date.now() - 1 },
        { url: 'not-an-https-origin' },
        { protocol: { major: 2, minor: 0 } },
      ]
    ) {
      await assertRejects(
        () => f.fp.accept({ ...bundle, ...changes }),
        LinkError,
      );
    }
    await f.fp.accept(bundle);
    await assertRejects(
      () => f.fp.challenge(bundle.id, 'wrong', homePin),
      LinkError,
    );
    await assertRejects(
      () => f.fp.challenge(bundle.id, bundle.secret, facadePin),
      LinkError,
    );
    const transcript = await f.fp.challenge(bundle.id, bundle.secret, homePin);
    await assertRejects(() =>
      f.hp.grant(bundle.id, {
        ...transcript,
        body: { ...transcript.body, incarnation: 'substituted' },
      }), LinkError);
    const grant = await f.hp.grant(bundle.id, transcript);
    await assertRejects(() =>
      f.fp.complete(bundle.id, {
        ...grant,
        body: { ...grant.body, revision: grant.body.revision + 1 },
      }, homePin), LinkError);
    await assertRejects(
      () => f.fp.complete(bundle.id, grant, facadePin),
      LinkError,
    );
    assertEquals((await f.fp.status())[0].state, 'pending');
  } finally {
    await f.close();
  }
});

Deno.test('enrollment fences collisions, revoked authority and delayed pending handshakes', async () => {
  const f = await fixture();
  try {
    const bundle = await f.create();
    await assertRejects(() => f.create(), LinkError, 'already');
    await f.fp.accept(bundle);
    await f.fp.accept(bundle);
    await assertRejects(
      () => f.fp.accept({ ...bundle, secret: 'changed' }),
      LinkError,
    );
    const transcript = await f.fp.challenge(bundle.id, bundle.secret, homePin);
    const grant = await f.hp.grant(bundle.id, transcript);
    const receipt = await f.fp.complete(bundle.id, grant, homePin);
    await f.hp.confirm(bundle.id, receipt);
    const revocation = await f.hp.revoke(bundle.id);
    assert(revocation.body.revision > grant.body.revision);
    await assertRejects(
      () => f.hp.grant(bundle.id, transcript),
      LinkError,
      'revoked',
    );
    await f.fp.retire(revocation, homePin);
    await f.reopen();
    await assertRejects(() => f.fp.active(), LinkError, 'not enrolled');
    await assertRejects(
      () => f.fp.complete(bundle.id, grant, homePin),
      LinkError,
      'revoked',
    );
  } finally {
    await f.close();
  }
});

Deno.test('pending expiration uses the supplied admission clock without an invented outage cutoff', async () => {
  const f = await fixture();
  try {
    const bundle = await f.create();
    await f.fp.accept(bundle);
    await assertRejects(
      () => f.fp.challenge(bundle.id, bundle.secret, homePin, bundle.expires),
      LinkError,
      'expired',
    );
    const transcript = await f.fp.challenge(
      bundle.id,
      bundle.secret,
      homePin,
      bundle.expires - 1,
    );
    const grant = await f.hp.grant(bundle.id, transcript, bundle.expires - 1);
    const receipt = await f.fp.complete(
      bundle.id,
      grant,
      homePin,
      bundle.expires - 1,
    );
    // Lost completion replies remain replayable after enrollment expiration.
    assertEquals(
      await f.fp.complete(bundle.id, grant, homePin, bundle.expires + 1),
      receipt,
    );
    assertEquals(await f.fp.active(), grant);
  } finally {
    await f.close();
  }
});
