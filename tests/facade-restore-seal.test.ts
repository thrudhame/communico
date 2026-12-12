import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { initializeNode } from '#engine/facade/identity.ts';
import { homePublicKeys, Pairings } from '#engine/facade/pairing.ts';
import { describePayload } from '#engine/backup/manifest.ts';
import { exportAccountAuth } from '#engine/facade/accounts.ts';
import { DomainOperations } from '#engine/facade/domain.ts';
import { Journal } from '#engine/facade/journal.ts';
import { exportOwnerControl } from '#engine/facade/ownership.ts';
import { startRestoreReplay } from '#engine/facade/restore-replay.ts';
import {
  LINK_CAPABILITIES,
  RESTORE_SEAL_CAPABILITY,
  RETAINED_DOMAIN_CAPABILITY,
} from '#engine/facade/protocol.ts';
import {
  appendLocalReceipt,
  recordRetainedArchiveFile,
  type ReplayResult,
  restoredReplayEntries,
  writeArchivePrefix,
} from '#engine/facade/restore-log.ts';
import { createRoom } from '#engine/room/create.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { receiptRows } from '#engine/server/ephemeral.ts';
import { project } from '#engine/server/project.ts';
import { receiptOperations } from '#engine/server/receipt-operations.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { installArchiveBlob } from '#engine/store/restore-archive.ts';
import { openTenant } from '#engine/tenant/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';

Deno.test('restore seal: enrollment completion contains the exact local manifest after restart', async function completionSeal() {
  const root = await Deno.makeTempDir({ prefix: 'seal-' });
  const homePin = 'a'.repeat(64), edgePin = 'b'.repeat(64);
  const server = 'seal.example', slot = 'replacement';
  const schemas = {
    server: serverSchema,
    tenant: tenantSchema,
    room: roomSchema,
  };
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
  function noArchiveFact(): never {
    throw new Error('local receipts cannot fall back to archive proof');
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
    const archive = join(root, 'archive-snapshot');
    await Deno.mkdir(archive);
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
        await oldStore.snapshot(join(archive, 'store'));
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
    const file = await describePayload(archive, 'store/server/data.db');
    await installArchiveBlob(join(archive, file.path), edge.directory, file);
    await tenant.tx(function createAlice(tx) {
      return tx.users.insert('alice', 'Alice');
    });
    const userId = '@alice:' + server;
    const { roomId } = await createRoom(home, {
      creator: userId,
      preset: 'private_chat',
    }, tenant.signer());
    await project(home, roomId);
    const [joinEvent] = await (await home.room(roomId)).query(
      "SELECT id FROM events WHERE json_extract(pdu,'$.type')='m.room.member' AND json_extract(pdu,'$.state_key')=?",
      [userId],
    );
    assert(joinEvent);
    const mark = {
      roomId,
      userId,
      receiptType: 'm.read' as const,
      threadId: null,
      eventIds: [String(joinEvent.id)],
      ts: 1,
      admission: { membershipEvent: String(joinEvent.id) },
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
      await recordRetainedArchiveFile(conn, identity.archiveDigest, file);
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
    assert(local.provenance === 'local' && local.family === 'domain');
    const errors: string[] = [];
    const replay = startRestoreReplay(edgeDb, {
      store: settings('edge'),
      directory: edge.directory,
      requireScope: () => Promise.resolve(),
      changed() {},
      blocked(_entry, error) {
        errors.push(String(error));
      },
    });
    const fresh = (await edgePairings()).pairing;
    await replay.hello(await fresh.captureReplicaBinding(), true);
    assertEquals(errors, []);
    const journal = new Journal(edgeDb, [RETAINED_DOMAIN_CAPABILITY]);
    const { records } = await journal.page(
      'home',
      'out',
      {
        source: slot,
        incarnation: node.incarnation,
        stream: 'domain:' + userId,
      },
      0,
      { maxBytes: 100_000, maxItems: 10 },
    );
    assertEquals(records.map((record) => record.payload), [{
      kind: 'retained-domain',
      restore: { id: local.id, digest: local.digest, local: identity.id },
      claim: { archive: identity.archiveDigest, retired: old.id, oldBinding },
      operation: local.receipt,
    }]);
    const homeDB = await home.server();
    const source = {
      archive: identity.archiveDigest,
      retired: old.id,
      oldBinding,
      log: identity.id,
    };
    await homeDB.tx(async function checkManifestIdentities(conn) {
      const [fact] = seal.manifest;
      assert(await hp.provesSealedLocal(conn, bundle.id, source, fact));
      for (const change of [{ id: 'other' }, { digest: 'f'.repeat(64) }]) {
        assert(
          !await hp.provesSealedLocal(conn, bundle.id, source, {
            ...fact,
            ...change,
          }),
        );
      }
      assert(
        !await hp.provesSealedLocal(conn, bundle.id, {
          ...source,
          log: 'other',
        }, fact),
      );
    });
    await exportOwnerControl(home, tenant, hp, bundle.id);
    await exportAccountAuth(home, tenant, hp, bundle.id, 'alice', false);
    const [record] = records;
    const incoming = new Journal(homeDB, [RETAINED_DOMAIN_CAPABILITY]);
    const owner = new DomainOperations(home, tenant, hp);
    await incoming.receive(slot, [record]);
    assert(await owner.apply(incoming, record, bundle.id, noArchiveFact));
    const applied = await incoming.result(slot, 'in', record, record);
    assertEquals((applied?.result as ReplayResult)?.disposition, 'applied');
    await incoming.receive(slot, [record]);
    assertEquals(
      await owner.apply(incoming, record, bundle.id, noArchiveFact),
      false,
    );
    assertEquals(await receiptOperations(homeDB, userId), [local.receipt]);
    assertEquals(
      (await receiptRows(homeDB, roomId)).map((row) => row.eventIds),
      [mark.eventIds],
    );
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
