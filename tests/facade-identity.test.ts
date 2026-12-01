import { assert, assertEquals, assertRejects } from '@std/assert';
import { requireDomainControl } from '#engine/facade/domain-control.ts';
import {
  initializeNode,
  loadNode,
  readProtectedFile,
} from '#engine/facade/identity.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import type { Grant } from '#engine/facade/pairing.ts';
import {
  activateRestoreAuthor,
  activeRestoreAuthor,
  localAuthorIncarnation,
  restoreAuthorMatches,
  RestoreAuthorProof,
} from '#engine/facade/restore-author.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';

const cfg = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});

Deno.test('explicit facade identity preserves common server name and unique signer across reopen', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-identity-' });
  let store = await openStore(cfg(dir), { schemas: { server: serverSchema } });
  try {
    const db = await store.server();
    await assertRejects(
      () => loadNode(db, 'logical.test', 'edge_a'),
      LinkError,
      'not been initialized',
    );
    assertEquals(await store.tenants(), []);
    const node = await initializeNode(db, 'logical.test', 'edge_a');
    const signer = node.signer();
    assertEquals(signer.serverName, 'logical.test');
    assert(/^ed25519:edge_a_[a-f0-9]+$/.test(signer.keyId));
    const publicKey = await importPublicKeyFromRaw(
      matrixBase64(node.publicKey, 32),
    );
    assert(
      await crypto.subtle.verify(
        'Ed25519',
        publicKey,
        matrixBase64(await signer.sign('proof'), 64),
        new TextEncoder().encode('proof'),
      ),
    );
    await assertRejects(
      () => initializeNode(db, 'other.test', 'edge_a'),
      LinkError,
    );
    await assertRejects(
      () => initializeNode(db, 'logical.test', 'edge_b'),
      LinkError,
    );
    await store.close();
    store = await openStore(cfg(dir), { schemas: { server: serverSchema } });
    const again = await initializeNode(
      await store.server(),
      'logical.test',
      'edge_a',
    );
    assertEquals(again.publicKey, node.publicKey);
    assertEquals(again.keyId, node.keyId);
    assertEquals(again.incarnation, node.incarnation);
    assertEquals(await store.tenants(), []);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('corrupt stored facade authority is refused and never regenerated', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-corrupt-' });
  const store = await openStore(cfg(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    const node = await initializeNode(db, 'logical.test', 'edge_a');
    await db.execute('UPDATE facade_node SET key_id=?', ['ed25519:wrong']);
    await assertRejects(
      () => initializeNode(db, 'logical.test', 'edge_a'),
      LinkError,
    );
    assertEquals(await db.query('SELECT public_key,key_id FROM facade_node'), [{
      public_key: node.publicKey,
      key_id: 'ed25519:wrong',
    }]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('restore author proof stays in its grant and a superseded epoch cannot become active again', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-restore-author-' });
  const schemas = { server: serverSchema };
  let store = await openStore(cfg(dir), { schemas });
  try {
    const db = await store.server();
    const node = await initializeNode(db, 'logical.test', 'edge_a');
    const key = { keyId: node.keyId, publicKey: node.publicKey };
    // The pairing owner authenticates the grant before the epoch layers use it.
    const grant: Grant = {
      signature: 'test-grant',
      body: {
        kind: 'facade-enrollment-grant',
        revision: 1,
        transcript: {
          signature: 'test-transcript',
          body: {
            kind: 'facade-enrollment-transcript',
            incarnation: node.incarnation,
            challenge: 'test-challenge',
            key,
            context: {
              id: 'test-pairing',
              server: node.server,
              node: node.node,
              url: 'https://edge.test',
              home: key,
              homePin: 'home-pin',
              facadePin: 'edge-pin',
              expires: 0,
              protocol: { major: 1, minor: 0 },
              required: [],
              secretHash: 'test-secret-hash',
            },
          },
        },
      },
    };
    const old = await RestoreAuthorProof.sign(grant, 'a'.repeat(32), node);
    const current = await RestoreAuthorProof.sign(grant, 'b'.repeat(32), node);
    const altered = old.signed;
    altered.body.incarnation = current.signed.body.incarnation;
    await assertRejects(
      () => RestoreAuthorProof.verify(grant, altered),
      LinkError,
    );
    const another = structuredClone(grant);
    another.body.revision++;
    await assertRejects(
      () => RestoreAuthorProof.verify(another, old.signed),
      LinkError,
    );
    await db.tx((conn) => activateRestoreAuthor(conn, old));
    await db.tx((conn) => activateRestoreAuthor(conn, current));
    await store.close();
    store = await openStore(cfg(dir), { schemas });
    const reopened = await store.server();
    const held = await activeRestoreAuthor(reopened, 'test-pairing');
    assertEquals(held, current.signed);
    await reopened.tx((conn) => activateRestoreAuthor(conn, current));
    await assertRejects(
      () => reopened.tx((conn) => activateRestoreAuthor(conn, old)),
      LinkError,
      'superseded',
    );
    const body = old.signed.body;
    const selection = {
      server: body.server,
      pairing: body.pairing,
      grantRevision: 1,
      ownerRevision: 1,
      localpart: 'alice',
      source: body.node,
      incarnation: body.incarnation,
    };
    await reopened.tx(async (conn) => {
      await conn.execute('INSERT INTO facade_owner_controls VALUES(?,1,?,?)', [
        body.pairing,
        'test-control-hash',
        JSON.stringify({
          body: {
            server: body.server,
            pairing: body.pairing,
            grantRevision: 1,
            nodes: [{ node: body.node, incarnation: body.enrolledIncarnation }],
          },
        }),
      ]);
      await conn.execute('INSERT INTO facade_owner_activation VALUES(?,1,?)', [
        body.pairing,
        'test-control-hash',
      ]);
      const unselectedGrant = structuredClone(grant);
      unselectedGrant.body.transcript.body.context.id = 'unselected-pairing';
      await activateRestoreAuthor(
        conn,
        await RestoreAuthorProof.sign(unselectedGrant, 'c'.repeat(32), node),
      );
      assertEquals(
        await localAuthorIncarnation(conn, node.node, node.incarnation),
        current.signed.body.incarnation,
        'local authorship must use the selected grant even when another pairing has an active alias',
      );
      assertEquals(
        await localAuthorIncarnation(conn, node.node, 'other-owner'),
        'other-owner',
      );
      await requireDomainControl(conn, selection);
      await assertRejects(
        () => requireDomainControl(conn, { ...selection, source: 'other' }),
        LinkError,
        'differs from active control',
      );
      const revised = {
        body: {
          server: body.server,
          pairing: body.pairing,
          grantRevision: 2,
          nodes: [{ node: body.node, incarnation: body.enrolledIncarnation }],
        },
      };
      await conn.execute('INSERT INTO facade_owner_controls VALUES(?,2,?,?)', [
        body.pairing,
        'revised-test-control-hash',
        JSON.stringify(revised),
      ]);
      await conn.execute(
        'UPDATE facade_owner_activation SET revision=2,body_hash=? WHERE pairing=?',
        ['revised-test-control-hash', body.pairing],
      );
      assertEquals(
        await localAuthorIncarnation(conn, node.node, node.incarnation),
        node.incarnation,
        'an alias from an earlier revision of the selected grant is not current',
      );
    });
    for (
      const [pairing, revision, owner, admitted] of [
        [body.pairing, 1, body.enrolledIncarnation, true],
        [body.pairing, 2, body.enrolledIncarnation, false],
        ['another-pairing', 1, body.enrolledIncarnation, false],
        [body.pairing, 1, 'another-owner', false],
      ] as const
    ) {
      assertEquals(
        await restoreAuthorMatches(
          reopened,
          pairing,
          revision,
          body.node,
          owner,
          body.incarnation,
        ),
        admitted,
      );
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('link private files refuse symlinks and permissive modes', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-protected-' });
  const path = dir + '/pair.json';
  try {
    await Deno.writeTextFile(path, 'protected', { mode: 0o600 });
    assertEquals(await readProtectedFile(path), 'protected');
    await Deno.chmod(path, 0o644);
    await assertRejects(() => readProtectedFile(path), LinkError);
    await Deno.chmod(path, 0o600);
    await Deno.symlink(path, dir + '/alias');
    await assertRejects(() => readProtectedFile(dir + '/alias'), LinkError);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
