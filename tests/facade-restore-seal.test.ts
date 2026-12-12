import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { initializeNode } from '#engine/facade/identity.ts';
import { homePublicKeys, Pairings } from '#engine/facade/pairing.ts';
import {
  LINK_CAPABILITIES,
  RESTORE_SEAL_CAPABILITY,
} from '#engine/facade/protocol.ts';
import {
  appendLocalReceipt,
  restoredReplayEntries,
  writeArchivePrefix,
} from '#engine/facade/restore-log.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant } from '#engine/tenant/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';

Deno.test('restore seal: enrollment completion contains the exact local manifest after restart', async function completionSeal() {
  const root = await Deno.makeTempDir({ prefix: 'seal-' });
  const homePin = 'a'.repeat(64), edgePin = 'b'.repeat(64);
  const server = 'seal.example', slot = 'replacement';
  const schemas = { server: serverSchema, tenant: tenantSchema };
  function settings(id: string) {
    return {
      dir: join(root, id),
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65_536,
      maxopenfiles: 8,
      idleseconds: 300,
    };
  }
  let home = await openStore(settings('home'), { schemas });
  let edge = await openStore(settings('edge'), { schemas });
  async function edgePairings(store = edge) {
    const db = await store.server();
    const node = await initializeNode(db, server, slot);
    return {
      node,
      pairing: new Pairings(db, node.signer(), node.publicKey, edgePin, node),
    };
  }
  try {
    const tenant = await openTenant(home, server, { create: true });
    let hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      homePin,
    );
    const input = {
      node: slot,
      url: 'https://edge.example',
      facadePin: edgePin,
      expires: Date.now() + 60_000,
      required: [...LINK_CAPABILITIES],
    };
    const oldStore = await openStore(settings('old'), { schemas });
    const old = await hp.create(input);
    const { key, oldBinding, oldGrant } = await (async function enrollOld() {
      try {
        const { node, pairing } = await edgePairings(oldStore);
        await pairing.accept(old);
        const grant = await hp.grant(
          old.id,
          await pairing.challenge(old.id, old.secret, homePin),
        );
        await hp.confirm(
          old.id,
          await pairing.complete(old.id, grant, homePin),
        );
        return {
          key: node.keyId,
          oldGrant: grant,
          oldBinding: createHash('sha256').update(canonicalJson(grant)).digest(
            'hex',
          ),
        };
      } finally {
        await oldStore.close();
      }
    })();
    await hp.revokeForRestore(old.id);
    const bundle = await hp.create({
      ...input,
      required: [...input.required, RESTORE_SEAL_CAPABILITY],
    });
    const identity = {
      id: 'recovery-log',
      archiveDigest: 'c'.repeat(64),
      oldBinding,
    };
    const mark = {
      roomId: '!room:seal.example',
      userId: '@alice:seal.example',
      receiptType: 'm.read' as const,
      threadId: null,
      eventIds: ['$target'],
      ts: 1,
      admission: { membershipEvent: '$join' },
    };
    await (await home.server()).tx(async function bindVerifiedFixture(conn) {
      const proof = await hp.checkArchiveReplacement(
        conn,
        oldGrant,
        bundle.id,
        true,
      );
      await conn.execute(
        'INSERT INTO facade_restore_bindings(replacement,archive,retired,old_binding) VALUES(?,?,?,?)',
        [
          proof.replacement,
          identity.archiveDigest,
          proof.retired,
          proof.fingerprint,
        ],
      );
    });
    const retiredKey = async function retiredKey() {
      return (await homePublicKeys(await home.server(), {
        server,
        keyId: tenant.signer().keyId,
        publicKey: tenant.publicB64,
      })).keys.find((entry) => entry.keyId === key)?.retiredAt;
    };
    assertEquals(await retiredKey(), null);
    await (await edge.server()).tx(async function addReceipt(conn) {
      await writeArchivePrefix(conn, identity, []);
      await appendLocalReceipt(conn, identity, slot, mark, []);
    });
    const local = (await restoredReplayEntries(await edge.server()))[0];
    const { node, pairing: fp } = await edgePairings();
    await fp.accept(bundle);
    const grant = await hp.grant(
      bundle.id,
      await fp.challenge(bundle.id, bundle.secret, homePin),
    );
    const first = await fp.complete(bundle.id, grant, homePin);
    const { seal } = first.body;
    assert(seal, 'fresh grant receipt must carry the local seal');
    assertEquals(seal.manifest, [{
      family: 'domain',
      id: local.id,
      digest: local.digest,
    }]);
    assertEquals(await retiredKey(), null);
    await edge.close();
    edge = await openStore(settings('edge'), { schemas });
    const retried = await (await edgePairings()).pairing.complete(
      bundle.id,
      grant,
      homePin,
    );
    assertEquals(retried, first);
    const edgeDb = await edge.server();
    const refused = await assertRejects(
      () =>
        edgeDb.tx((conn) => appendLocalReceipt(conn, identity, slot, mark, [])),
      MatrixError,
      'local restore is sealed',
    );
    assertEquals(refused.status, 503);
    assertEquals(await restoredReplayEntries(edgeDb), [local]);
    const altered = {
      ...first.body,
      seal: { ...seal, digest: '0'.repeat(64) },
    };
    await assertRejects(
      async function confirmBadDigest() {
        await hp.confirm(bundle.id, {
          body: altered,
          signature: await node.signer().sign(canonicalJson(altered)),
        });
      },
      Error,
      'restore seal differs from its manifest',
    );
    assertEquals(await retiredKey(), null);
    await hp.confirm(bundle.id, retried, 9);
    assertEquals(await retiredKey(), 9);
    await home.close();
    home = await openStore(settings('home'), { schemas });
    hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      homePin,
    );
    await hp.confirm(bundle.id, first, 10);
    assertEquals(await retiredKey(), 9);
    const changed = {
      ...first.body,
      seal: {
        ...seal,
        manifest: [],
        last: null,
        digest: createHash('sha256').update('[]').digest('hex'),
      },
    };
    await assertRejects(
      async function confirmChangedManifest() {
        await hp.confirm(bundle.id, {
          body: changed,
          signature: await node.signer().sign(canonicalJson(changed)),
        });
      },
      Error,
      'enrollment transcript collision',
    );
    assertEquals(await retiredKey(), 9);
  } finally {
    await edge.close();
    await home.close();
    await Deno.remove(root, { recursive: true });
  }
});
