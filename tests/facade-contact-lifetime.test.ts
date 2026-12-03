import { assertEquals, assertRejects, assertStrictEquals } from '@std/assert';
import { setConfigForTests } from '#engine/config.ts';
import { certificatePin } from '#engine/facade/identity.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { LINK_CAPABILITIES, LINK_VERSION } from '#engine/facade/protocol.ts';
import { openFacadeRuntime } from '#engine/facade/runtime.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { facadeTls } from './support/facade-tls.ts';

async function awaitContactPhase(
  work: Promise<unknown>,
  phase: string,
  watchdogMs = 30_000,
) {
  // Watchdog for a missing event, not a response-time assertion. The write
  // remains held until the test explicitly releases it, however long this takes.
  const missing = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    missing.reject(new Error(`contact lifetime fixture stalled: ${phase}`));
  }, watchdogMs);
  try {
    await Promise.race([work, missing.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function withContactFixture(
  exercise: () => Promise<void>,
  close: () => Promise<void>,
) {
  try {
    await exercise();
  } catch (failure) {
    try {
      await close();
    } catch (error) {
      console.error('contact fixture teardown:', error);
    }
    throw failure;
  }
  await close();
}

Deno.test('contact fixture reports a rejected request before write entry', async () => {
  const entered = Promise.withResolvers<void>();
  const failure = new Error('request failed before write entry');
  const waiting = awaitContactPhase(
    Promise.all([entered.promise, Promise.reject(failure)]),
    'first authenticated response and diagnostic write entry',
  );
  assertStrictEquals(await assertRejects(() => waiting), failure);
});

Deno.test('contact fixture reports the primary failure even when a request cannot drain', async () => {
  const failure = new Error('request phase failed');
  const stalled = Promise.withResolvers<void>();
  const err = await assertRejects(() =>
    withContactFixture(
      () => Promise.reject(failure),
      () => awaitContactPhase(stalled.promise, 'request drain', 0),
    )
  );
  assertStrictEquals(err, failure);
});

async function contactLifetime(fault?: Error) {
  const tls = await facadeTls();
  const options = (side: string) => ({
    dir: tls.dir + '/' + side,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  });
  setConfigForTests({
    server: { name: 'logical.test', role: 'facade' },
    federation: { enabled: false },
    facade: {
      nodeid: 'edge_a',
      url: 'https://facade.test',
      pairfile: '',
      linkcert: tls.dir + '/facade.crt',
      linkkey: tls.dir + '/facade.key',
      linkcacerts: [tls.dir + '/ca.crt'],
    },
  });
  const home = await openStore(options('home'), {
    schemas: { server: serverSchema, tenant: tenantSchema },
  });
  const runtime = await openFacadeRuntime(options('edge'));
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const writes: number[] = [];
  const requests: Promise<void>[] = [];
  let closed = false;
  async function exercise() {
    const tenant = await openTenant(home, 'logical.test', { create: true });
    await runtime.initialize();
    const homePin = certificatePin(tls.home.cert);
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      homePin,
    );
    const fp = await runtime.pairings();
    const bundle = await hp.create({
      node: 'edge_a',
      url: 'https://facade.test',
      facadePin: certificatePin(tls.facade.cert),
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await fp.accept(bundle);
    const grant = await hp.grant(
      bundle.id,
      await fp.challenge(bundle.id, bundle.secret, homePin),
    );
    await hp.confirm(bundle.id, await fp.complete(bundle.id, grant, homePin));
    const tx = runtime.server.tx.bind(runtime.server);
    runtime.server.tx = (fn, settings) =>
      tx(async (conn) => {
        const execute = conn.execute.bind(conn);
        conn.execute = async (sql, values) => {
          if (sql.startsWith('UPDATE facade_key_roster SET last_home_ms=')) {
            writes.push(Number(values?.[0]));
            if (writes.length === 1) {
              entered.resolve();
              await release.promise;
              if (fault) throw fault;
            }
          }
          return await execute(sql, values);
        };
        return await fn(conn);
      }, settings);
    // Isolate the contact boundary from unrelated journal I/O. Authentication
    // and the retained diagnostic transaction still use the real native store.
    runtime.journal.streams = () => Promise.resolve([]);
    const envelope = {
      protocol: LINK_VERSION,
      server: 'logical.test',
      required: LINK_CAPABILITIES,
      source: 'home',
      incarnation: bundle.id,
      pairing: bundle.id,
    };
    const call = async () => {
      const response = await runtime.handle(
        new Request('https://facade.test/_communico/link/v1/hello', {
          headers: { 'x-communico-link': JSON.stringify(envelope) },
        }),
        homePin,
      );
      assertEquals(response.status, 200);
      await response.body?.cancel();
    };
    const first = call();
    requests.push(first);
    await awaitContactPhase(
      Promise.all([entered.promise, first]),
      'first authenticated response and diagnostic write entry',
    );
    requests.push(...Array.from({ length: 15 }, call));
    await awaitContactPhase(
      Promise.all(requests),
      'all authenticated responses while the diagnostic write is held',
    );
    assertEquals(writes.length, 1, 'only the held write has started');
    const closing = runtime.close();
    void closing.then(() => {
      closed = true;
    }, () => {
      closed = true;
    });
    await Promise.resolve();
    assertEquals(closed, false, 'shutdown retains the outstanding write');
    release.resolve();
    await awaitContactPhase(
      fault
        ? assertRejects(() => closing).then((error) =>
          assertStrictEquals(error, fault)
        )
        : closing,
      'shutdown drains the diagnostic write',
    );
    assertEquals(
      writes.length,
      fault ? 1 : 2,
      'one in-flight flush and one coalesced suffix',
    );
    const reopened = await openStore(options('edge'), {
      schemas: { server: serverSchema, tenant: tenantSchema },
    });
    try {
      const [row] = await (await reopened.server()).query(
        'SELECT last_home_ms FROM facade_key_roster WHERE singleton=1',
      );
      assertEquals(row.last_home_ms, fault ? null : Math.max(...writes));
    } finally {
      await reopened.close();
    }
  }
  async function teardown() {
    release.resolve();
    try {
      await awaitContactPhase(Promise.allSettled(requests), 'request drain');
    } finally {
      try {
        await awaitContactPhase(
          fault && writes.length > 0
            ? assertRejects(() => runtime.close())
            : runtime.close(),
          'runtime shutdown',
        );
      } finally {
        try {
          await home.close();
        } finally {
          try {
            await tls.close();
          } finally {
            setConfigForTests({});
          }
        }
      }
    }
  }
  await withContactFixture(exercise, teardown);
}

Deno.test('home contact diagnostics never hold authenticated requests and shutdown drains the exact maximum', () =>
  contactLifetime());
Deno.test('home contact failures stay owned by shutdown without failing authenticated requests or retaining open storage', () =>
  contactLifetime(new Error('injected contact persistence failure')));
