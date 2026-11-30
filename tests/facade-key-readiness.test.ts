import { assert, assertEquals } from '@std/assert';
import { config, setConfigForTests } from '#engine/config.ts';
import { closeApp, openReplicaApp } from '#engine/app.ts';
import { queryKeys } from '#engine/client/e2ee.ts';
import { queryUserKeys, userDevices } from '#engine/federation/e2ee.ts';
import { openFacadeRuntime } from '#engine/facade/runtime.ts';
import {
  DirectoryReplicas,
  exportDirectoryReplica,
} from '#engine/facade/directory.ts';
import { facadeTls } from './support/facade-tls.ts';
import { isKeyStream } from '#engine/facade/devices.ts';
import { certificatePin } from '#engine/facade/identity.ts';
import { exportPublicReplica, PublicReplicas } from '#engine/facade/public.ts';
import { bounded } from './helpers/server-process.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { object } from '#engine/facade/protocol.ts';
import { type Tenant } from '#engine/tenant/index.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { validateUpload } from '#engine/tenant/e2ee.ts';
import { fixture } from './support/facade-device-link-fixture.ts';

for (const complete of [true, false]) {
  Deno.test(
    complete
      ? 'cold public key reads wait for a received semantic bootstrap with home offline'
      : 'cold public key reads refuse a received semantic bootstrap missing a fact with home offline',
    async () => {
      const tls = await facadeTls();
      const f = await fixture(false, 0, certificatePin(tls.facade.cert));
      let runtime: Awaited<ReturnType<typeof openFacadeRuntime>> | undefined;
      const controller = new AbortController();
      try {
        const user = '@alice:logical.test';
        const body = { device_keys: { [user]: ['LAN'] } };
        const key = {
          user_id: user,
          device_id: 'LAN',
          algorithms: [],
          keys: { 'ed25519:LAN': 'home-public' },
          signatures: {},
        };
        const identity = await deviceIdentity(f.ht, 'alice', 'LAN');
        await f.ht.tx((tx) =>
          tx.e2ee.upload(
            identity,
            validateUpload({ device_keys: key }, user, 'LAN', config().e2ee),
          )
        );
        const pub = await exportPublicReplica(
          f.home,
          f.ht,
          'alice',
          f.node.node,
          f.bundle.id,
        );
        assert(pub);
        await f.ej.receive('home', [pub]);
        await new PublicReplicas(f.edge, f.et, f.fp).apply(f.ej, pub);
        const directory = await exportDirectoryReplica(
          f.home,
          f.ht,
          f.node.node,
          f.bundle.id,
        );
        assert(directory);
        await f.ej.receive('home', [directory]);
        await new DirectoryReplicas(await f.edge.server(), f.fp, 'logical.test')
          .apply(f.ej, directory);
        const records = await f.hs.bootstrap('alice', f.bundle.id);
        const declaration = records.find((record) =>
          record.type === 'key-bootstrap'
        );
        assert(declaration);
        assert(records.length > 1);
        await f.edge.close();
        setConfigForTests({
          server: { name: 'logical.test', role: 'facade' },
          media: { root: f.dir + '/media' },
          federation: { enabled: true },
          facade: {
            phase: 'f2',
            nodeid: f.node.node,
            url: 'https://facade.test',
            linkcert: tls.dir + '/facade.crt',
            linkkey: tls.dir + '/facade.key',
            linkcacerts: [tls.dir + '/ca.crt'],
          },
        });
        runtime = await openFacadeRuntime({
          ...config().store,
          dir: f.dir + '/edge',
          library: './.native/libturso_ffi.so',
        });
        const granted = await runtime.grantedTenant();
        assert(granted);
        const attempted = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const retried = Promise.withResolvers<void>();
        const cancelAttempted = Promise.withResolvers<void>();
        let missing = 0;
        const app = await openReplicaApp(runtime.store, granted, {
          ...runtime,
          signer: granted.signer(),
          keys: await runtime.verificationKeys(),
          sender: undefined,
          ingress: undefined,
        });
        const tenantTx = app.tenant.tx.bind(app.tenant);
        app.tenant.tx = async <T>(fn: Parameters<Tenant['tx']>[0]) => {
          try {
            return await tenantTx(fn) as T;
          } catch (error) {
            if (error instanceof MatrixError && error.status === 503) {
              if (++missing === 3) attempted.resolve();
              if (missing === 6) retried.resolve();
              if (missing === 8) cancelAttempted.resolve();
              await resume.promise;
            }
            throw error;
          }
        };
        if (!complete) {
          await runtime.journal.receive('home', [declaration]);
          resume.resolve();
          const outcomes = await bounded(Promise.allSettled([
            queryUserKeys(body, controller.signal),
            userDevices(user, controller.signal),
            queryKeys(user, body, controller.signal),
          ]));
          for (const outcome of outcomes) {
            assert(
              outcome.status === 'rejected' &&
                outcome.reason instanceof MatrixError,
            );
            assertEquals(outcome.reason.status, 503);
            assertEquals(outcome.reason.errcode, 'M_UNAVAILABLE');
          }
          return;
        }
        const streams = runtime.journal.streams.bind(runtime.journal);
        // Hold inbox discovery, not the checker's durable read of received facts.
        runtime.journal.streams = async (peer, direction) =>
          (await streams(peer, direction)).filter((stream) =>
            direction !== 'in' || !isKeyStream(stream)
          );
        let settled = false;
        const reads = Promise.all([
          queryUserKeys(body, controller.signal),
          userDevices(user, controller.signal),
          queryKeys(user, body, controller.signal),
        ]).finally(() => {
          settled = true;
        });
        reads.catch(() => {});
        try {
          await bounded(attempted.promise);
          for (const record of records) {
            await runtime.journal.receive('home', [record]);
          }
          resume.resolve();
          await bounded(retried.promise);
          assert(!settled);
          const cancelled = new AbortController();
          const reason = new DOMException('cancelled key read', 'AbortError');
          const lookup = userDevices(user, cancelled.signal);
          lookup.catch(() => {});
          await bounded(cancelAttempted.promise);
          cancelled.abort(reason);
          assertEquals(await bounded(lookup.catch((error) => error)), reason);
          assert(!settled);
          runtime.journal.streams = streams;
          await runtime.changed();
          const [federation, devices, client] = await bounded(reads);
          assertEquals(
            object(object(object(federation.device_keys)[user]).LAN).keys,
            key.keys,
          );
          assertEquals(
            object(client.device_keys)[user],
            object(federation.device_keys)[user],
          );
          assertEquals(
            (devices.devices as { device_id: string }[]).map((d) =>
              d.device_id
            ),
            ['LAN'],
          );
        } finally {
          resume.resolve();
          controller.abort();
          await reads.catch(() => {});
        }
      } finally {
        controller.abort();
        await runtime?.close();
        await closeApp();
        await f.close();
        await tls.close();
        setConfigForTests({});
      }
    },
  );
}
