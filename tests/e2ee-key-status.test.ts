import { assert, assertEquals, assertRejects } from '@std/assert';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { purgeRestoredKeyPools, validateUpload } from '#engine/tenant/e2ee.ts';
import { config } from '#engine/config.ts';
import { e2eeExtension } from '#engine/sliding-sync/extensions.ts';
import {
  activateTenantAuthority,
  captureSessionAuthority,
  installSessionAuthority,
} from '#engine/tenant/session-authority.ts';
import {
  captureFallbackFacts,
  type FallbackProvenance,
  importFallbackFact,
  withholdRestoredFallbacks,
} from '#engine/tenant/fallback-publications.ts';
import {
  b64encodeStd,
  exportPublicKeyRaw,
  generateSigningKeypair,
  signJson,
} from '#engine/signing-primitives.js';
import { MatrixError } from '#engine/matrix-error.ts';

Deno.test('paired spare status: replay and reordering are scoped to exact revision and live incarnation', async () => {
  const root = await Deno.makeTempDir({ prefix: 'spare-status-' });
  const homeIncarnation = 'home-store',
    edgeIncarnation = 'edge-store',
    edgeNode = 'edge';
  const localpart = 'alice', deviceId = 'PHONE', server = 'status.test';
  const user = `@${localpart}:${server}`, algorithm = 'signed_curve25519';
  const pubKey = () => b64encodeStd(crypto.getRandomValues(new Uint8Array(32)));
  const pair = await generateSigningKeypair() as CryptoKeyPair;
  const signer = 'ed25519:' + deviceId;
  const document = await signJson(
    {
      user_id: user,
      device_id: deviceId,
      algorithms: [],
      keys: {
        [signer]: b64encodeStd(await exportPublicKeyRaw(pair.publicKey)),
      },
    },
    user,
    signer,
    pair.privateKey,
  );
  const a = await signJson(
    { key: pubKey(), fallback: true },
    user,
    signer,
    pair.privateKey,
  );
  const b = await signJson(
    { key: pubKey(), fallback: true },
    user,
    signer,
    pair.privateKey,
  );
  const open = (name: string) =>
    openStore({
      dir: `${root}/${name}`,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { tenant: tenantSchema, server: serverSchema } });
  const home = await open('home'), edge = await open('edge');
  try {
    const ht = await openTenant(home, server, { create: true });
    const et = await openTenant(edge, server, { create: true });
    const hd = await home.tenant(server), ed = await edge.tenant(server);
    for (
      const [db, node, incarnation] of [[hd, 'home', homeIncarnation], [
        ed,
        edgeNode,
        edgeIncarnation,
      ]] as const
    ) {
      await db.tx((conn) =>
        activateTenantAuthority(conn, {
          homeIncarnation,
          edgeIncarnation,
          edgeNode,
          node,
          incarnation,
        })
      );
    }
    await ht.tx(async (tx) => {
      await tx.users.insert(localpart, 'Alice');
      await tx.devices.upsert(deviceId, localpart, null);
    });
    await et.tx((tx) => tx.users.insert(localpart, 'Alice'));
    const roster = async () => {
      const view = await hd.tx((conn) =>
        captureSessionAuthority(conn, localpart)
      );
      await ed.tx((conn) => installSessionAuthority(conn, localpart, view));
    };
    await roster();
    let device = await deviceIdentity(ht, localpart, deviceId);
    const upload = (key: unknown) =>
      ht.tx((tx) =>
        tx.e2ee.upload(
          device,
          validateUpload(
            {
              device_keys: document,
              fallback_keys: { [algorithm + ':same-id']: key },
            },
            user,
            deviceId,
            config().e2ee,
          ),
        )
      );
    const publication = async () => {
      const [pub] = await hd.tx((conn) =>
        captureFallbackFacts(conn, localpart)
      );
      assert(pub?.kind === 'publication');
      return pub;
    };
    const receive = (
      pub: Awaited<ReturnType<typeof publication>>,
      provenance: FallbackProvenance = 'live',
    ) =>
      ed.tx((conn) =>
        importFallbackFact(conn, localpart, 'home', pub, provenance)
      );
    const claim = () =>
      et.tx((tx) => tx.e2ee.claim(localpart, deviceId, algorithm));
    const notes = () => ed.tx((conn) => captureFallbackFacts(conn, localpart));
    const mark = (note: Awaited<ReturnType<typeof notes>>[number]) =>
      hd.tx((conn) =>
        importFallbackFact(conn, localpart, edgeNode, note, 'live')
      );
    const status = () => ht.tx((tx) => tx.e2ee.status(device));
    // Invalid material can stay in a legacy local pool but never goes public.
    await upload({ ...a, key: pubKey() });
    assertEquals(
      await hd.tx((conn) => captureFallbackFacts(conn, localpart)),
      [],
    );
    await assertRejects(claim, MatrixError, 'operation owner unavailable');
    await upload(a);
    const first = await publication();
    await receive(first);
    assertEquals(await claim(), { [algorithm + ':same-id']: a });
    const [oldUse] = await notes();
    await ed.tx(withholdRestoredFallbacks);
    await receive(first);
    await assertRejects(claim, MatrixError, 'operation owner unavailable');
    assertEquals(await notes(), [oldUse]);
    await upload(b);
    const second = await publication();
    assert(second.revision > first.revision);
    await receive(second, 'archive'); // A newer revision from the archive.
    await receive(second); // Duplicate transport never confirms archived data.
    await assertRejects(claim, MatrixError, 'operation owner unavailable');
    await receive(first, 'restored-live'); // Stale even in a new generation.
    await assertRejects(claim, MatrixError, 'operation owner unavailable');
    await receive(second, 'restored-live');
    assertEquals(await claim(), { [algorithm + ':same-id']: b });
    await upload(a);
    const third = await publication();
    await upload(b);
    const fourth = await publication();
    await receive(fourth);
    await receive(third, 'archive');
    await receive(first);
    assertEquals(await claim(), { [algorithm + ':same-id']: b });
    const currentUse = (await notes()).find((note) =>
      note.revision === fourth.revision
    )!;
    await mark(oldUse);
    assertEquals((await status()).unused, [algorithm]);
    await mark(currentUse);
    const used = await status();
    assertEquals(used.unused, []);
    await mark(oldUse);
    await mark(currentUse);
    await upload(b);
    assertEquals(await status(), used);
    assertEquals((await publication()).revision, fourth.revision);
    await upload(a); // Even a return to exactly the old key gets a new revision.
    await mark(oldUse);
    assertEquals((await status()).unused, [algorithm]);

    await ht.tx((tx) => tx.devices.delete(deviceId, localpart));
    await roster();
    await receive(first);
    await mark(oldUse);
    assertEquals(await claim(), null);
    assertEquals(
      await ht.tx((tx) => tx.devices.byId(deviceId, localpart)),
      null,
    );
    await ht.tx((tx) => tx.devices.upsert(deviceId, localpart, null));
    await roster();
    device = await deviceIdentity(ht, localpart, deviceId);
    await assertRejects(claim, MatrixError, 'operation owner unavailable');
    await upload(a);
    const recreated = await publication();
    assert(recreated.deviceIncarnation !== first.deviceIncarnation);
    await receive(recreated);
    await receive(first);
    await mark(oldUse);
    assertEquals((await status()).unused, [algorithm]);
    assertEquals(await claim(), { [algorithm + ':same-id']: a });
  } finally {
    await home.close();
    await edge.close();
    await Deno.remove(root, { recursive: true });
  }
});

for (const state of ['fresh', 'claimed', 'restored'] as const) {
  Deno.test(
    'key status: explicit empty pools survive ' + state + ' and reopen',
    async () => {
      const dir = await Deno.makeTempDir({ prefix: 'key-status-' });
      const settings = {
        dir,
        library: './.native/libturso_ffi.so',
        checkpointlogbytes: 65536,
        maxopenfiles: 8,
        idleseconds: 300,
      };
      const schemas = { tenant: tenantSchema, server: serverSchema };
      let store = await openStore(settings, { schemas });
      try {
        let tenant = await openTenant(store, 'status.test', { create: true });
        await tenant.tx(async (tx) => {
          await tx.users.insert('alice', 'Alice');
          await tx.devices.upsert('PHONE', 'alice', null);
        });
        const device = await deviceIdentity(tenant, 'alice', 'PHONE');
        if (state !== 'fresh') {
          await tenant.tx((tx) =>
            tx.e2ee.upload(
              device,
              validateUpload(
                {
                  one_time_keys: {
                    'signed_curve25519:once': { key: 'once', signatures: {} },
                  },
                  fallback_keys: {
                    'signed_curve25519:fallback': {
                      key: 'fallback',
                      signatures: {},
                      fallback: true,
                    },
                  },
                },
                '@alice:status.test',
                'PHONE',
                config().e2ee,
              ),
            )
          );
          if (state === 'claimed') {
            await tenant.tx((tx) =>
              tx.e2ee.claim('alice', 'PHONE', 'signed_curve25519')
            );
            await tenant.tx((tx) =>
              tx.e2ee.claim('alice', 'PHONE', 'signed_curve25519')
            );
          } else {
            await (await store.tenant('status.test')).tx(purgeRestoredKeyPools);
          }
        }
        for (const reopen of [false, true]) {
          if (reopen) {
            await store.close();
            store = await openStore(settings, { schemas });
            tenant = await openTenant(store, 'status.test');
          }
          const status = await tenant.tx((tx) => tx.e2ee.status(device));
          assertEquals(status.counts, { signed_curve25519: 0 });
          assertEquals(status.unused, []);
          const extension = await e2eeExtension({
            enabled: true,
            server: await store.server(),
            tenant,
            device,
            since: null,
            through: 0,
          });
          assert(extension);
          assertEquals(extension.response.device_one_time_keys_count, {
            signed_curve25519: 0,
          });
          assertEquals(extension.response.device_unused_fallback_key_types, []);
        }
      } finally {
        await store.close();
        await Deno.remove(dir, { recursive: true });
      }
    },
  );
}
