import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { closeApp, openApp } from '#engine/app.ts';
import { createBackup } from '#engine/backup/bundle.ts';
import { config, loadedConfig, setConfigForTests } from '#engine/config.ts';
import {
  AccountSnapshots,
  exportAccountAuth,
} from '#engine/facade/accounts.ts';
import { AuthLinkHealth } from '#engine/facade/auth.ts';
import { JournalClient, openJournalClient } from '#engine/facade/client.ts';
import { startHomeLinks } from '#engine/facade/home.ts';
import type { InboxView } from '#engine/facade/inbox-receipts.ts';
import { Journal } from '#engine/facade/journal.ts';
import { enrollLink } from '#engine/facade/link.ts';
import { OwnerControls } from '#engine/facade/ownership.ts';
import { Pairings, type Signed } from '#engine/facade/pairing.ts';
import {
  EMPTY_CUT,
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  type LinkRecord,
  object,
  roamingStream,
  type Stream,
} from '#engine/facade/protocol.ts';
import {
  type ObserveCut,
  ReplicaCutPending,
  ReplicaReadiness,
} from '#engine/facade/readiness.ts';
import { RoomReplicas } from '#engine/facade/replication.ts';
import {
  dispatchRoamingWake,
  HomeLinkHealth,
  needsAuthBootstrapWake,
  RoamingRuntime,
  selectAppliedAuthExports,
  shouldBindRoamingAuthority,
} from '#engine/facade/roaming-runtime.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import { openFacadeRuntime } from '#engine/facade/runtime.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { JournalReconciler } from '#engine/facade/worker.ts';
import { writeProtectedFile } from '#engine/facade/identity.ts';
import { roomSchema } from '#engine/room/index.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { restoreArchiveRoot } from '#engine/store/restore-archive.ts';
import {
  b64encodeStd,
  exportPublicKeyRaw,
  generateSigningKeypair,
  signJson,
} from '#engine/signing-primitives.js';
import { openStore } from '#engine/store/index.ts';
import { deleteDevices } from '#engine/tenant/devices.ts';
import type { Json } from '#engine/tenant/e2ee.ts';
import { tenantSchema } from '#engine/tenant/index.ts';
import type { DeviceCut } from '#engine/tenant/roaming-devices.ts';
import type { AuthorityFact } from '#engine/tenant/session-authority.ts';
import type { SignatureOperation } from '#engine/tenant/signature-operations.ts';
import { registerUser } from '#engine/tenant/users.ts';
import { homeFacadeOperations } from '#root/api/admin/facade.ts';
import { operationHandler } from '#root/api/admin/handler.ts';
import { adminCall } from './admin-client.ts';
import {
  FacadeObservations,
  facadeProcess,
  observeJournalCompletion,
} from './helpers/facade-process.ts';
import { facadeTls } from './support/facade-tls.ts';
import { latch, watchdog } from './support/ordering.ts';
import { listen, password } from './support/roaming-http.ts';
import {
  limits,
  nodeId,
  type pair,
  server,
  withPair,
} from './support/roaming-pair.ts';

Deno.test('home link health follows worker transitions for each pairing', async function homeLinkHealthTransitions() {
  const health = new HomeLinkHealth();
  const losses: [string, boolean][] = [];
  const first = health.onDeliveryLoss('pair', () => {
    losses.push(['first', health.canDeliver('pair')]);
  });
  const second = health.onDeliveryLoss('pair', () => {
    losses.push(['second', health.canDeliver('pair')]);
  });
  health.setHealthy('other', true);
  assertEquals(health.canDeliver('pair'), false);
  health.setHealthy('pair', false);
  health.setHealthy('pair', true);
  health.setHealthy('pair', true);
  await delay(1000);
  assertEquals(health.canDeliver('pair'), true);
  assertEquals(losses, []);

  health.setHealthy('pair', false);
  health.setHealthy('pair', false);
  assertEquals(health.canDeliver('pair'), false);
  assertEquals(health.canDeliver('other'), true);
  assertEquals(losses, [['first', false], ['second', false]]);

  first();
  first();
  health.setHealthy('pair', true);
  health.setHealthy('pair', false);
  second();
  assertEquals(losses, [['first', false], ['second', false], [
    'second',
    false,
  ]]);
});

Deno.test('roaming wake dispatch publishes local facts before notifying other streams', function roamingWakeDispatch() {
  const home = { source: 'home', incarnation: 'pairing' };
  const user = `@alice:${server}`;
  const inbox = { ...home, stream: roamingStream(user, 1, 5) };
  const access = { ...home, stream: roamingStream(user, 1, 3) };
  const inbound = { ...inbox, source: nodeId, incarnation: 'edge-inc' };
  const auth = { ...home, stream: `auth:${user}` };
  const calls: (string | readonly Stream[])[] = [];
  const publish = () => calls.push('publish');
  const notify = (streams: readonly Stream[]) => calls.push(streams);

  dispatchRoamingWake([], publish, notify);
  dispatchRoamingWake([inbox, access], publish, notify);
  dispatchRoamingWake([inbound], publish, notify, 'home');
  dispatchRoamingWake([auth, inbox, inbound, access], publish, notify, 'home');
  assertEquals(calls, ['publish', [inbound], 'publish', [auth, inbound]]);
});

Deno.test('roaming authority binds on a compatible Facade hello with no accounts', function bindingOnEmptyHello() {
  const empty = new Set<string>();
  const alice = new Set(['alice']);
  assertEquals(shouldBindRoamingAuthority(false, false, empty, empty), false);
  assertEquals(shouldBindRoamingAuthority(true, false, empty, empty), true);
  assertEquals(shouldBindRoamingAuthority(true, true, empty, empty), false);
  assertEquals(shouldBindRoamingAuthority(true, true, empty, alice), true);
  assertEquals(shouldBindRoamingAuthority(true, true, alice, empty), true);
  assertEquals(
    shouldBindRoamingAuthority(true, true, alice, new Set(['bob'])),
    true,
  );
});

async function stageHomeDeviceCut(
  f: Awaited<ReturnType<typeof pair>>,
  fixture: DisposableStack,
) {
  await f.selectAccount();
  const source = new RoamingCuts(f.home, f.tenant, f.hp, undefined, {
    pairing: f.pairing,
    selected: new Set(['alice']),
    devices: true,
  });
  await source.pin(f.pairing, 'alice');
  await source.publish(f.pairing);
  const stream = {
    source: 'home',
    incarnation: f.pairing,
    stream: roamingStream(`@alice:${server}`, f.revision, 3),
  };
  const [record] = (await f.hj.page(nodeId, 'out', stream, 0, limits)).records;
  assert(record);
  await f.fj.receive('home', [record]);
  const readiness = new ReplicaReadiness(new HomeLinkHealth());
  fixture.defer(() => readiness.close());
  const failures: [unknown, Stream | undefined][] = [];
  const links = {
    journal: f.fj,
    readiness,
    connected: () => true,
    wake: () => {},
    failed: (error: unknown, stream?: Stream) => failures.push([error, stream]),
  };
  const runtime = new RoamingRuntime(
    f.facade,
    await f.facadeTenant(),
    f.fp,
    f.pairing,
    'home',
    links,
    f.node,
  );
  fixture.defer(() => runtime.close());
  return { runtime, stream, record, readiness, failures };
}

Deno.test('incompatible roaming hello fences v3 intake and application', async function fenceIncompatibleIntake() {
  await withPair(async (f) => {
    using fixture = new DisposableStack();
    const { runtime, stream } = await stageHomeDeviceCut(f, fixture);
    runtime.hello(true);
    assertEquals(await runtime.deviceSelection(stream, f.revision), true);
    runtime.hello(false);
    const refusal = await assertRejects(() => runtime.apply(stream), LinkError);
    assertEquals(refusal.code, 'LINK_ROAMING_NOT_SELECTED');
    assertEquals(await runtime.deviceSelection(stream, f.revision), false);
    assertEquals((await f.fj.heads('home', 'in', stream)).applied, EMPTY_CUT);
  });
});

Deno.test('a durable roaming apply notifies readiness when refresh fails', async function reportPostApplyFailure() {
  await withPair(async (f) => {
    using fixture = new DisposableStack();
    const { runtime, stream, record, readiness, failures } =
      await stageHomeDeviceCut(f, fixture);
    runtime.hello(true);
    const failure = new Error('transient selection refresh failure');
    const refresh = runtime.refresh.bind(runtime);
    runtime.refresh = () => Promise.reject(failure);
    let notified = 0;
    fixture.defer(readiness.onApplied(() => notified++));

    const result = await runtime.apply(stream).catch((error) => error);
    const applied = (await f.fj.heads('home', 'in', stream)).applied;
    assertEquals(applied, { sequence: record.sequence, hash: record.hash });
    assertEquals(
      { result, notified, failures },
      { result: true, notified: 1, failures: [[failure, stream]] },
    );
    assert(failures[0][0] === failure);
    runtime.refresh = refresh;
    assertEquals(await runtime.apply(stream), false, 'exact replay is settled');
    assertEquals(notified, 1);
  });
});

Deno.test('home selection requires an applied ACK for a current auth export', async function appliedAuthSelection() {
  await withPair(async (f) => {
    const db = await f.home.server();
    const selected = (peer = nodeId, pairing = f.pairing, name = server) =>
      selectAppliedAuthExports(db, f.hj, peer, pairing, name);
    assertEquals(await selected(), []);
    await f.selectAccount();
    const auth = {
      source: 'home',
      incarnation: f.pairing,
      stream: `auth:@alice:${server}`,
    };
    const cut = (await f.hj.heads(nodeId, 'out', auth)).received;
    assertEquals(cut.sequence, 1);
    assertEquals(await selected(), []);
    await f.hj.ack(nodeId, auth, cut, EMPTY_CUT);
    assertEquals(await selected(), []);
    const response = await f.client.push(auth, [], EMPTY_CUT);
    assertEquals(response.applied, cut);
    await f.hj.ack(
      nodeId,
      auth,
      response.received,
      response.applied,
      response.results,
    );
    assertEquals(await selected(), ['alice']);
    assertEquals(await selected('other_peer'), []);
    assertEquals(await selected(nodeId, 'other-pairing'), []);
    assertEquals(await selected(nodeId, f.pairing, 'other.test'), []);
    await db.execute(
      'DELETE FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
      [nodeId, f.pairing, auth.stream],
    );
    assertEquals((await f.hj.acknowledged(nodeId, auth)).applied, cut);
    assertEquals(await selected(), []);
  });
});

Deno.test('only auth for an unselected local account needs a bootstrap wake', function authBootstrapWake() {
  const selected = new Set(['alice']);
  assertEquals(
    needsAuthBootstrapWake(selected, `auth:@bob:${server}`, server),
    true,
  );
  assertEquals(
    needsAuthBootstrapWake(selected, `auth:@alice:${server}`, server),
    false,
  );
  assertEquals(
    needsAuthBootstrapWake(selected, `domain:@bob:${server}`, server),
    false,
  );
  assertEquals(
    needsAuthBootstrapWake(selected, 'auth:@bob:other.test', server),
    false,
  );
  assertEquals(
    needsAuthBootstrapWake(selected, `auth:@:${server}`, server),
    false,
  );
  assertEquals(
    needsAuthBootstrapWake(selected, 'auth:@bob:extra:logical.test', server),
    false,
  );
  assertEquals(
    needsAuthBootstrapWake(selected, 'auth:@bob:[::1]:8448', '[::1]:8448'),
    true,
  );
});

Deno.test('roaming publication pins each selected account once', async function pinSelectedAccounts() {
  await withPair(async (f) => {
    using fixture = new DisposableStack();
    await f.selectAccount();
    const alice = {
      source: 'home',
      incarnation: f.pairing,
      stream: `auth:@alice:${server}`,
    };
    async function acknowledgeAccount(stream: Stream) {
      const { received, applied, results } = await f.client.push(
        stream,
        [],
        EMPTY_CUT,
      );
      await f.hj.ack(nodeId, stream, received, applied, results);
    }
    await acknowledgeAccount(alice);
    const readiness = new ReplicaReadiness(new HomeLinkHealth());
    fixture.defer(() => readiness.close());
    const roaming = new RoamingRuntime(
      f.home,
      f.tenant,
      f.hp,
      f.pairing,
      nodeId,
      { journal: f.hj, readiness, connected: () => true, wake: () => {} },
    );
    fixture.defer(() => roaming.close());
    roaming.hello(true);
    const pins: string[] = [];
    const originalPin = RoamingCuts.prototype.pin;
    RoamingCuts.prototype.pin = async function countAccountPins(pairing, user) {
      const result = await originalPin.call(this, pairing, user);
      pins.push(user);
      return result;
    };
    fixture.defer(() => {
      RoamingCuts.prototype.pin = originalPin;
    });

    await roaming.publish(() => {});
    await roaming.publish(() => {});
    const afterRepeat = [...pins];
    const bob = await exportAccountAuth(
      f.home,
      f.tenant,
      f.hp,
      f.pairing,
      'bob',
      false,
    );
    await f.client.push(bob, [bob], EMPTY_CUT);
    const owners = new OwnerControls(
      await f.facade.server(),
      await f.facade.tenant(server),
      f.fp,
      f.node,
    );
    assert(
      await new AccountSnapshots(
        f.facade,
        await f.facadeTenant(),
        f.fp,
        owners,
      ).apply(f.fj, bob),
    );
    await acknowledgeAccount(bob);
    await roaming.publish(() => {});
    await roaming.publish(() => {});
    assertEquals({ afterRepeat, pins }, {
      afterRepeat: ['alice'],
      pins: ['alice', 'bob'],
    });
  });
});

function liveRoamingConfig(
  dir: string,
  side: 'home' | 'facade',
  url: string,
  pollseconds = 3600,
  notify: 'websocket' | 'poll' = 'websocket',
) {
  return {
    server: { name: server, role: side },
    store: { dir: `${dir}/${side}-store` },
    media: { root: `${dir}/${side}-media` },
    federation: { enabled: false },
    facade: {
      phase: 'f2',
      nodeid: nodeId,
      nodes: side === 'home' ? [nodeId] : [],
      url,
      notify,
      // By default, let the writers and link notices progress without scans.
      pollseconds,
      reconnectmaxseconds: 3600,
      replicatecredentials: true,
      linkcert: `${dir}/${side}.crt`,
      linkkey: `${dir}/${side}.key`,
      linkcacerts: [`${dir}/ca.crt`],
    },
    lanhttps: { bind: side === 'home' ? '192.168.90.2' : '' },
  };
}

Deno.test('new account roams after the active facade applies its auth export', async function newAccountRoaming() {
  const tls = await facadeTls();
  let edge: Awaited<ReturnType<typeof openFacadeRuntime>> | undefined;
  let transport: Awaited<ReturnType<typeof startLinkTransport>> | undefined;
  let links: Awaited<ReturnType<typeof startHomeLinks>> | undefined;
  let homeOpened = false;
  let homeHttp: Awaited<ReturnType<typeof listen>> | undefined;
  let edgeHttp: Awaited<ReturnType<typeof listen>> | undefined;
  const held = latch();
  const release = latch();
  const published = latch();
  const attempted = latch();
  const originalPush = JournalClient.prototype.push;
  const originalPublish = RoamingRuntime.prototype.publish;
  const originalSelect = RoamingRuntime.prototype.deviceSelection;
  const originalAck = Journal.prototype.ack;

  try {
    transport = await startLinkTransport({
      hostname: '127.0.0.1',
      port: 0,
      tls: tls.facade,
      authorize: (pin, address) => edge!.authorize(pin, address),
      handle: (request, pin) => edge!.handle(request, pin),
    });
    setConfigForTests(liveRoamingConfig(tls.dir, 'facade', transport.url));
    edge = await openFacadeRuntime();
    await edge.initialize();
    setConfigForTests(liveRoamingConfig(tls.dir, 'home', transport.url));
    const home = await openApp();
    homeOpened = true;
    const hp = new Pairings(
      home.server,
      home.tenant.signer(),
      home.tenant.publicB64,
      tls.homePin,
    );
    const bundle = await hp.create({
      node: nodeId,
      url: transport.url,
      facadePin: tls.facadePin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    const fp = await edge.pairings();
    await fp.accept(bundle);
    await enrollLink(hp, bundle.id, tls.home, bundle.secret);
    const revision = (await fp.active()).body.revision;
    const auth = `auth:@newuser:${server}`;
    const roaming = (localpart: string, version: number) =>
      roamingStream(`@${localpart}:${server}`, revision, version);
    const authStream = { source: 'home', incarnation: bundle.id, stream: auth };
    const v3 = { ...authStream, stream: roaming('newuser', 3) };
    const journal = new Journal(home.server, LINK_SUPPORTED);
    const aliceReady = latch();
    const newUserReady = latch();
    const refusals: [number, string][] = [];
    const applied: string[] = [];
    let homeRoaming: RoamingRuntime | undefined;
    RoamingRuntime.prototype.deviceSelection = function observeHomeSelection(
      stream,
      ...args
    ) {
      if (stream.source === nodeId) homeRoaming = this;
      return originalSelect.call(this, stream, ...args);
    };
    RoamingRuntime.prototype.publish = async function observePublication(
      changed,
    ) {
      const exported = this === homeRoaming &&
        (await journal.heads(nodeId, 'out', authStream)).received.sequence > 0;
      const result = await originalPublish.call(this, changed);
      if (exported) published.release();
      return result;
    };
    JournalClient.prototype.push = async function holdNewAccount(...args) {
      const [stream] = args;
      if (stream.stream === auth) {
        held.release();
        await release.wait;
      }
      try {
        return await originalPush.apply(this, args);
      } catch (error) {
        if (
          stream.stream.endsWith(`:@newuser:${server}`) &&
          error instanceof LinkError &&
          error.code === 'LINK_ROAMING_NOT_SELECTED'
        ) refusals.push([error.status, error.code]);
        throw error;
      } finally {
        if (stream.stream === v3.stream) attempted.release();
      }
    };
    Journal.prototype.ack = async function observeDurableHomeAck(...args) {
      const [peer, stream] = args;
      const result = await originalAck.apply(this, args);
      if (peer !== nodeId || result.applied.sequence === 0) return result;
      if (stream.stream === roaming('alice', 6)) aliceReady.release();
      if (
        [auth, ...[3, 4, 6].map((version) => roaming('newuser', version))]
          .includes(stream.stream) && !applied.includes(stream.stream)
      ) applied.push(stream.stream);
      if (stream.stream === roaming('newuser', 6)) newUserReady.release();
      return result;
    };

    await registerUser(home.tenant, { localpart: 'alice', password });
    links = await startHomeLinks(home);
    await watchdog(aliceReady.wait, 'existing account reaches ROAMING_READY');
    assert(homeRoaming);
    const registered = await registerUser(home.tenant, {
      localpart: 'newuser',
      password,
    });
    await watchdog(held.wait, 'new auth export held before delivery');
    await watchdog(published.wait, 'Home publication while auth is held');
    const edgeDb = await edge.store.tenant(server);
    assertEquals(
      await edgeDb.query(
        'SELECT localpart FROM account_auth_snapshots WHERE localpart=?',
        ['newuser'],
      ),
      [],
    );
    assertEquals(
      (await journal.acknowledged(nodeId, authStream)).applied.sequence,
      0,
    );
    const premature =
      (await journal.heads(nodeId, 'out', v3)).received.sequence;
    if (premature) await watchdog(attempted.wait, 'premature wire v3 attempt');
    assertEquals(refusals, [], 'Facade refused roaming for unapplied auth');
    assertEquals(premature, 0, 'Home published v3 before auth application');

    release.release();
    await watchdog(newUserReady.wait, 'new account reaches ROAMING_READY');
    assertEquals(applied, [
      auth,
      v3.stream,
      roaming('newuser', 4),
      roaming('newuser', 6),
    ]);
    assertEquals(refusals, []);
    const tenant = await edge.grantedTenant();
    assert(tenant);
    homeHttp = await listen(home);
    edgeHttp = await listen({ tenant, server: edge.server, store: edge.store });
    assert(registered.access_token);
    for (const ingress of [homeHttp, edgeHttp]) {
      const { status, body } = await ingress.call(
        'account/whoami',
        registered.access_token,
      );
      assertEquals([status, body.user_id], [200, registered.user_id]);
    }
  } finally {
    release.release();
    try {
      await homeHttp?.close();
      await edgeHttp?.close();
      await links?.close();
      await transport?.close();
      await edge?.close();
      if (homeOpened) await closeApp();
    } finally {
      Journal.prototype.ack = originalAck;
      JournalClient.prototype.push = originalPush;
      RoamingRuntime.prototype.publish = originalPublish;
      RoamingRuntime.prototype.deviceSelection = originalSelect;
      setConfigForTests({});
      await tls.close();
    }
  }
});

async function openLiveRoamingPair(
  fixture: AsyncDisposableStack,
  pollseconds?: number,
  notify: 'websocket' | 'poll' = 'websocket',
) {
  const tls = await facadeTls();
  fixture.defer(tls.close);
  fixture.defer(() => setConfigForTests({}));
  const transport = await startLinkTransport({
    hostname: '127.0.0.1',
    port: 0,
    tls: tls.facade,
    authorize: (pin, address) => edge.authorize(pin, address),
    handle: (request, pin) => edge.handle(request, pin),
  });
  fixture.defer(transport.close);
  setConfigForTests(
    liveRoamingConfig(
      tls.dir,
      'facade',
      transport.url,
      notify === 'poll' ? pollseconds : undefined,
      notify,
    ),
  );
  const facadeSettings = loadedConfig();
  const edge = await openFacadeRuntime();
  fixture.defer(edge.close);
  await edge.initialize();
  setConfigForTests(
    liveRoamingConfig(tls.dir, 'home', transport.url, pollseconds, notify),
  );
  const home = await openApp();
  fixture.defer(closeApp);
  const hp = new Pairings(
    home.server,
    home.tenant.signer(),
    home.tenant.publicB64,
    tls.homePin,
  );
  const fp = await edge.pairings();
  async function enroll() {
    const bundle = await hp.create({
      node: nodeId,
      url: transport.url,
      facadePin: tls.facadePin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await fp.accept(bundle);
    await enrollLink(hp, bundle.id, tls.home, bundle.secret);
    return bundle;
  }
  const bundle = await enroll();
  const revision = (await fp.active()).body.revision;
  return {
    edge,
    home,
    hp,
    revision,
    transport,
    tls,
    facadeSettings,
    enroll,
    connect: () => openJournalClient(hp, bundle.id, tls.home),
  };
}

Deno.test('LAN HTTPS admin pairing and replacement both reject the public hostname', async function rejectCollidingReplacement() {
  await using fixture = new AsyncDisposableStack();
  const { edge, home, hp, connect, tls, facadeSettings } =
    await openLiveRoamingPair(fixture);
  const { pairing: retired } = (await connect()).peer;
  const archive = join(tls.dir, 'backup');
  await Deno.mkdir(facadeSettings.config.media.root, { recursive: true });
  await createBackup(edge.store, archive, facadeSettings);
  const archiveRoot = restoreArchiveRoot(config().store.dir);
  fixture.defer(async () => {
    try {
      await Deno.chmod(archiveRoot, 0o700);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  });
  const handler = operationHandler(homeFacadeOperations(home));
  const bundlefile = join(tls.dir, 'replacement.json');
  const body = {
    node: nodeId,
    url: `https://${server}:9443`,
    facadePin: tls.facadePin,
    expires: Date.now() + 60000,
    bundlefile,
  };
  async function request(operation: string, input: typeof body) {
    const result = await handler(
      new Request(`http://localhost/v1/facade/${operation}`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    );
    return { status: result.status, body: await result.json() };
  }
  const refused = {
    status: 400,
    body: {
      ok: false,
      error: {
        code: 'BAD_REQUEST',
        message: 'LAN HTTPS requires a distinct facade link hostname',
      },
    },
  };
  assertEquals(await request('pair', body), refused);
  const replacement = { ...body, retired, archive, fenced: true };
  const result = await request('replace', replacement);
  assertEquals(
    { status: result.status, state: (await hp.connection(retired)).state },
    { status: 400, state: 'paired' },
  );
  assertEquals(result, refused);
  await assertRejects(() => Deno.stat(bundlefile), Deno.errors.NotFound);
});

Deno.test('a retired pairing wake cannot replace the active Facade publication', async function keepActivePublication() {
  await using fixture = new AsyncDisposableStack();
  const { edge, hp, connect, tls, enroll } = await openLiveRoamingPair(fixture);
  const originalAdmission = RoamingCuts.prototype.admission;
  type Wake = Parameters<typeof originalAdmission>[0]['wake'];
  const wakes = new Set<Wake>();
  RoamingCuts.prototype.admission = function captureWake(links) {
    wakes.add(links.wake);
    return originalAdmission.call(this, links);
  };
  fixture.defer(() => {
    RoamingCuts.prototype.admission = originalAdmission;
  });
  const originalPublish = RoamingRuntime.prototype.publish;
  const publications: string[] = [];
  RoamingRuntime.prototype.publish = function recordPublication() {
    publications.push(this.pairing);
    return Promise.resolve(false);
  };
  fixture.defer(() => {
    RoamingRuntime.prototype.publish = originalPublish;
  });
  const retired = await connect();
  await retired.hello();
  const fp = await edge.pairings();
  await fp.retire(await hp.revoke(retired.peer.pairing), tls.homePin);
  await edge.changed();
  const active = await enroll();
  await (await openJournalClient(hp, active.id, tls.home)).hello();
  assertEquals(publications, [retired.peer.pairing, active.id]);
  assertEquals(wakes.size, 2);
  const [retiredWake, activeWake] = wakes;
  const stream = (incarnation: string): Stream => ({
    source: nodeId,
    incarnation,
    stream: roamingStream(`@alice:${server}`, 1, 3),
  });

  // Both callbacks run before the scheduler's queued microtask drains.
  activeWake([stream(active.id)]);
  retiredWake([stream(retired.peer.pairing)]);
  await Promise.resolve();
  assertEquals(publications, [retired.peer.pairing, active.id, active.id]);
});

Deno.test('newborn login and revocation progress during routine poll auth ACKs', async function pollBootstrapAndRevocation() {
  await using fixture = new AsyncDisposableStack();
  const { edge, home, hp, revision, connect } = await openLiveRoamingPair(
    fixture,
    2,
    'poll',
  );
  const { pairing } = (await connect()).peer;
  const existing = ['alice', 'bob'];
  const user = `@newborn:${server}`;
  const newbornAuth = `auth:${user}`;
  const newAccess: Stream = {
    source: 'home',
    incarnation: pairing,
    stream: roamingStream(user, revision, 3),
  };
  const firstReady = new Map(existing.map((localpart) => [
    roamingStream(`@${localpart}:${server}`, revision, 6),
    latch(),
  ]));
  const routineAuth = new Set(
    existing.map((name) => `auth:@${name}:${server}`),
  );
  const routineACK = latch();
  const newbornReady = latch();
  const revocation = latch();
  const allowNewbornAuth = latch();
  const heldNewbornAuth = latch();
  const journal = new Journal(home.server, LINK_SUPPORTED);
  let watchingRefresh = false;
  let revocationAfter = Infinity;
  const wakes: string[] = [];
  const authPush = new AsyncLocalStorage<string>();

  // Attribute publication requests to the auth reconciliation that spawned
  // them. Parallel poll and roaming-stream wakes are allowed to publish.
  const originalPush = JournalReconciler.prototype['push'];
  JournalReconciler.prototype['push'] = function traceAuthPush(...args) {
    const { stream } = args[0];
    return watchingRefresh && routineAuth.has(stream)
      ? authPush.run(stream, () => originalPush.apply(this, args))
      : originalPush.apply(this, args);
  };
  const originalPublish = RoamingRuntime.prototype.publish;
  RoamingRuntime.prototype.publish = function observeAuthWake(changed) {
    const stream = authPush.getStore();
    if (stream) wakes.push(stream);
    return originalPublish.call(this, changed);
  };
  const originalWirePush = JournalClient.prototype.push;
  JournalClient.prototype.push = async function holdNewbornAuth(...args) {
    if (args[0].stream === newbornAuth) {
      heldNewbornAuth.release();
      await allowNewbornAuth.wait;
    }
    return await originalWirePush.apply(this, args);
  };
  const originalAck = Journal.prototype.ack;
  Journal.prototype.ack = async function observeBootstrapAcks(...args) {
    const [peer, stream] = args;
    const routine = peer === nodeId && authPush.getStore() === stream.stream;
    const before = routine
      ? (await this.acknowledged(peer, stream)).applied.sequence
      : 0;
    const result = await originalAck.apply(this, args);
    if (peer !== nodeId || result.applied.sequence <= before) return result;
    firstReady.get(stream.stream)?.release();
    if (routine && heldNewbornAuth.released) routineACK.release();
    if (stream.stream === roamingStream(user, revision, 6)) {
      newbornReady.release();
    }
    if (
      stream.stream === newAccess.stream &&
      result.applied.sequence > revocationAfter
    ) revocation.release();
    return result;
  };
  fixture.defer(() => {
    JournalReconciler.prototype['push'] = originalPush;
    RoamingRuntime.prototype.publish = originalPublish;
    JournalClient.prototype.push = originalWirePush;
    Journal.prototype.ack = originalAck;
    authPush.disable();
  });
  for (const localpart of existing) {
    await registerUser(home.tenant, { localpart, password });
  }
  const links = await startHomeLinks(home);
  fixture.defer(links.close);
  fixture.defer(allowNewbornAuth.release);
  await watchdog(
    Promise.all([...firstReady.values()].map((item) => item.wait)),
    'both existing accounts reach ROAMING_READY',
  );

  const homeHttp = await listen(home);
  fixture.defer(homeHttp.close);
  const tenant = await edge.grantedTenant();
  assert(tenant);
  const edgeHttp = await listen({
    tenant,
    server: edge.server,
    store: edge.store,
  });
  fixture.defer(edgeHttp.close);
  watchingRefresh = true;
  await registerUser(home.tenant, {
    localpart: 'newborn',
    password,
    accessToken: null,
  });
  const login = await homeHttp.call('login', undefined, {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user },
    password,
    device_id: 'NEWBORN',
  });
  assertEquals(login.status, 200);
  const token = login.body.access_token;
  assert(typeof token === 'string');
  await watchdog(heldNewbornAuth.wait, 'newborn auth waiting to be delivered');
  // Supply a deliberate unchanged freshness declaration. The runtime no
  // longer produces one on every poll or unrelated tenant write.
  await exportAccountAuth(home.store, home.tenant, hp, pairing, 'alice', true);
  await watchdog(routineACK.wait, 'selected account auth refresh acknowledged');
  allowNewbornAuth.release();
  await watchdog(newbornReady.wait, 'newborn account reaches ROAMING_READY');
  const whoami = await edgeHttp.call('account/whoami', token);
  assertEquals([whoami.status, whoami.body.user_id], [200, user]);

  revocationAfter = (await journal.heads(nodeId, 'out', newAccess)).received
    .sequence;
  const logout = await homeHttp.call('logout', token, {});
  assertEquals(logout.status, 200);
  await watchdog(revocation.wait, 'Facade acknowledges the newer v3 cut');
  const revoked = await edgeHttp.call('account/whoami', token);
  assertEquals([revoked.status, revoked.body.errcode], [
    401,
    'M_UNKNOWN_TOKEN',
  ]);
  await links.close();
  assertEquals(
    [...new Set(wakes)],
    [],
    'routine auth ACK scheduled publication',
  );
});

Deno.test('Facade shutdown drains an admitted roaming readiness apply', async function drainRoamingApplyOnClose() {
  await using fixture = new AsyncDisposableStack();
  const { edge, home, revision } = await openLiveRoamingPair(
    fixture,
    2,
    'poll',
  );
  const ready = roamingStream(`@alice:${server}`, revision, 6);
  const journal = new Journal(edge.server, LINK_SUPPORTED);
  const entered = latch();
  const release = latch();
  const order: string[] = [];
  let applied: boolean | string | undefined;
  const originalApply = RoamingRuntime.prototype.apply;
  RoamingRuntime.prototype.apply = async function holdReadyApply(stream) {
    if (
      stream.source !== 'home' || stream.stream !== ready || entered.released
    ) {
      return await originalApply.call(this, stream);
    }
    const record = await journal.next('home', stream);
    if (!record) return await originalApply.call(this, stream);
    entered.release();
    await release.wait;
    try {
      const result = await originalApply.call(this, stream);
      applied = (await journal.heads('home', 'in', stream)).applied.hash ===
        record.hash;
      order.push('applied');
      return result;
    } catch (error) {
      applied = error instanceof Error ? error.message : String(error);
      throw error;
    }
  };
  fixture.defer(() => {
    RoamingRuntime.prototype.apply = originalApply;
  });
  await registerUser(home.tenant, { localpart: 'alice', password });
  const links = await startHomeLinks(home);
  fixture.defer(links.close);
  fixture.defer(release.release);
  await watchdog(entered.wait, 'Facade inbox enters the v6 apply');
  const closing = edge.close().then(() => order.push('closed'));
  release.release();
  await watchdog(closing, 'Facade drains the held inbox apply before closing');
  assertEquals({ applied, order }, {
    applied: true,
    order: ['applied', 'closed'],
  });
});

Deno.test(
  'poll delivery health refreshes on each authenticated journal RPC',
  async function pollJournalContacts(t) {
    await using fixture = new AsyncDisposableStack();
    const { connect } = await openLiveRoamingPair(fixture, 1, 'poll');
    const client = await connect();
    const { node, incarnation, pairing } = client.peer;
    const incoming = {
      source: 'home',
      incarnation: pairing,
      stream: 'poll-contact',
    };
    const outgoing = { source: node, incarnation, stream: incoming.stream };
    const originalReconciled = AuthLinkHealth.prototype.reconciled;
    const originalReceive = Journal.prototype.receive;
    const contacts: string[] = [];
    let contactsAtReceipt: string[] = [];
    AuthLinkHealth.prototype.reconciled = function recordContact(id) {
      contacts.push(id);
      originalReconciled.call(this, id);
    };
    Journal.prototype.receive = function beforeReceipt(...args) {
      contactsAtReceipt = contacts.slice();
      return originalReceive.apply(this, args);
    };
    fixture.defer(() => {
      AuthLinkHealth.prototype.reconciled = originalReconciled;
      Journal.prototype.receive = originalReceive;
    });

    await t.step('hello refreshes delivery health', async () => {
      await client.hello();
      assertEquals(contacts.splice(0), [pairing]);
    });
    await t.step('push refreshes before journal receipt', async () => {
      await client.push(incoming, [], EMPTY_CUT);
      assertEquals(contacts.splice(0), [pairing]);
      assertEquals(contactsAtReceipt, [pairing]);
    });
    await t.step('pull refreshes delivery health', async () => {
      await client.pull(outgoing, 0);
      assertEquals(contacts.splice(0), [pairing]);
    });
    await t.step('ack refreshes delivery health', async () => {
      await client.ack(outgoing, {
        received: EMPTY_CUT,
        applied: EMPTY_CUT,
        results: [],
      });
      assertEquals(contacts.splice(0), [pairing]);
    });
  },
);

Deno.test('connected classic sync exchanges roaming inbox requests and releases at both ingresses', async function roamingSyncWakes() {
  await using fixture = new AsyncDisposableStack();
  const { edge, home, revision } = await openLiveRoamingPair(fixture);
  const observations = new FacadeObservations();
  const localpart = 'syncuser';
  const subject = `@${localpart}:${server}`;
  const stream = roamingStream(subject, revision, 5);
  const releasePublished = latch();
  const compatible = latch();
  const domainReady = latch();
  const complete = Journal.prototype.complete;
  const ack = Journal.prototype.ack;
  const hello = JournalClient.prototype.hello;
  const push = JournalClient.prototype.push;
  const publish = RoamingRuntime.prototype.publish;
  let holdHello = false;
  const hellos = new Set<ReturnType<typeof hello>>();
  const publishing = new Set<Promise<boolean>>();
  function inboxFact(record: LinkRecord) {
    return (record.payload as Signed<InboxView>).body.fact;
  }

  // A later hello can recover a missing wake. Once the request starts its
  // trip to the Facade, hold that recovery path until the release is exported.
  JournalClient.prototype.hello = async function holdRecoveryHello(...args) {
    if (holdHello) await releasePublished.wait;
    const run = hello.apply(this, args).finally(() => hellos.delete(run));
    hellos.add(run);
    const result = await run;
    if (result.roamingReady) compatible.release();
    return result;
  };
  JournalClient.prototype.push = async function sendInboxRequest(...args) {
    const [target, records] = args;
    if (
      !holdHello && target.source === 'home' && target.stream === stream &&
      records.length > 0
    ) {
      holdHello = true;
      // Drain publication already scheduled by earlier hello requests before
      // the peer can apply this request and stage its release.
      await Promise.allSettled(hellos);
      while (publishing.size) await Promise.allSettled(publishing);
    }
    return await push.apply(this, args);
  };
  RoamingRuntime.prototype.publish = function observeInboxExport(changed) {
    const run = publish.call(this, (streams) => {
      if (streams.some((s) => s.source === nodeId && s.stream === stream)) {
        releasePublished.release();
      }
      changed(streams);
    }).finally(() => publishing.delete(run));
    publishing.add(run);
    return run;
  };
  Journal.prototype.ack = async function observeDomainReady(...args) {
    const [peer, target] = args;
    const result = await ack.apply(this, args);
    if (
      peer === nodeId && target.stream === `domain:${subject}` &&
      result.applied.sequence > 0
    ) domainReady.release();
    return result;
  };
  Journal.prototype.complete = observeJournalCompletion(
    complete,
    (peer, record) => observations.accept({ kind: 'applied', peer, record }),
    () => {},
  );
  fixture.defer(() => {
    Journal.prototype.complete = complete;
    Journal.prototype.ack = ack;
    JournalClient.prototype.hello = hello;
    JournalClient.prototype.push = push;
    RoamingRuntime.prototype.publish = publish;
  });
  const links = await startHomeLinks(home);
  fixture.defer(links.close);
  fixture.defer(releasePublished.release);
  await watchdog(compatible.wait, 'Home negotiates the account export format');
  const { user_id: user, access_token: token } = await registerUser(
    home.tenant,
    { localpart, password, deviceId: 'HOME' },
  );
  assert(token);
  const ready = roamingStream(user, revision, 6);
  await watchdog(
    Promise.all([
      domainReady.wait,
      ...['home', nodeId].map((source) =>
        observations.applied(ready, (record) => record.source === source)
      ),
    ]),
    'both ingresses apply roaming readiness and Facade applies account data',
  );
  const tenant = await edge.grantedTenant();
  assert(tenant);
  const homeHttp = await listen(home);
  fixture.defer(homeHttp.close);
  const edgeHttp = await listen({
    tenant,
    server: edge.server,
    store: edge.store,
  });
  fixture.defer(edgeHttp.close);

  const ingresses = [
    { source: 'home', peer: nodeId, http: homeHttp },
    { source: nodeId, peer: 'home', http: edgeHttp },
  ];
  for (const { source, peer, http } of ingresses) {
    const after = observations.mark();
    const { status, body } = await http.call('sync?timeout=0', token);
    assertEquals(
      status,
      200,
      `${source} classic sync: ${JSON.stringify(body)}`,
    );
    assert(typeof body.next_batch === 'string');
    const request = inboxFact(
      await watchdog(
        observations.applied(
          stream,
          (record) =>
            record.source === source && inboxFact(record).kind === 'request',
          after,
        ),
        `${peer} applies ${source}'s inbox request`,
      ),
    );
    assert(request.kind === 'request');
    await watchdog(
      observations.applied(stream, (record) => {
        const fact = inboxFact(record);
        return record.source === peer && fact.kind === 'release' &&
          fact.id === request.id && fact.device === request.device;
      }, after),
      `${source} applies ${peer}'s matching inbox release`,
    );
  }
});

function observePendingInbox(
  fixture: AsyncDisposableStack,
  stream: string,
  pending: () => void,
) {
  const original = ReplicaReadiness.prototype.wait;
  ReplicaReadiness.prototype.wait = function observeInboxWait<T>(
    read: (observe: ObserveCut) => Promise<T>,
    request: AbortSignal,
    remoteDeadline?: AbortSignal,
  ): Promise<T> {
    return (original<T>).call(
      this,
      async function readInboxCut(observe) {
        try {
          return await read(observe);
        } catch (error) {
          if (
            error instanceof ReplicaCutPending && error.needsHome &&
            error.stream === stream
          ) pending();
          throw error;
        }
      },
      request,
      remoteDeadline,
    );
  };
  fixture.defer(() => {
    ReplicaReadiness.prototype.wait = original;
  });
}

Deno.test('home roaming sync survives a poll boundary and wakes on actual notice loss', async function homeSyncLinkHealth() {
  await using fixture = new AsyncDisposableStack();
  const pollseconds = 1;
  const { home, revision, transport } = await openLiveRoamingPair(
    fixture,
    pollseconds,
  );
  const observations = new FacadeObservations();
  const localpart = 'syncuser';
  const subject = `@${localpart}:${server}`;
  const inboxStream = roamingStream(subject, revision, 5);
  const ready = roamingStream(subject, revision, 6);
  const noticeOpened = latch();
  const noticeEnded = latch();
  const originalNotices = JournalClient.prototype.notices;
  const originalComplete = Journal.prototype.complete;
  const originalReconcile = JournalReconciler.prototype.reconcile;
  let reconciling: ReturnType<typeof originalReconcile> | undefined;
  let held:
    | { pending: ReturnType<typeof latch>; resume: ReturnType<typeof latch> }
    | undefined;
  JournalClient.prototype.notices = async function* observeLiveNotices(
    ...args
  ) {
    let opened = false;
    try {
      for await (const notice of originalNotices.apply(this, args)) {
        opened = true;
        noticeOpened.release();
        yield notice;
      }
    } finally {
      if (opened) noticeEnded.release();
    }
  };
  Journal.prototype.complete = observeJournalCompletion(
    originalComplete,
    (peer, record) => observations.accept({ kind: 'applied', peer, record }),
    () => {},
  );
  JournalReconciler.prototype.reconcile = function delayReconciliation(
    ...args
  ) {
    return reconciling = held
      ? held.resume.wait.then(() => originalReconcile.apply(this, args))
      : originalReconcile.apply(this, args);
  };
  observePendingInbox(fixture, inboxStream, () => held?.pending.release());
  fixture.defer(() => {
    JournalClient.prototype.notices = originalNotices;
    Journal.prototype.complete = originalComplete;
    JournalReconciler.prototype.reconcile = originalReconcile;
  });

  const links = await startHomeLinks(home);
  fixture.defer(links.close);
  const { access_token: token } = await registerUser(home.tenant, {
    localpart,
    password,
    deviceId: 'HOME',
  });
  assert(token);
  await watchdog(
    Promise.all([
      noticeOpened.wait,
      ...['home', nodeId].map((source) =>
        observations.applied(ready, (record) => record.source === source)
      ),
      observations.applied(
        `domain:${subject}`,
        (record) => record.source === 'home',
      ),
    ]),
    'open notices and reciprocal roaming readiness',
  );
  const http = await listen(home);
  fixture.defer(http.close);

  async function holdSync() {
    const gate = { pending: latch(), resume: latch() };
    const previous = reconciling;
    held = gate;
    await previous;
    const result = http.call('sync?timeout=0', token);
    fixture.defer(async () => {
      gate.resume.release();
      await result.catch(() => {});
    });
    await watchdog(
      Promise.race([
        gate.pending.wait,
        result.then(({ status, body }) => {
          throw new Error(
            `sync before its release: ${status} ${JSON.stringify(body)}`,
          );
        }),
      ]),
      'Home waits for its exact v5 inbox release',
    );
    return { result, resume: gate.resume.release };
  }

  // Let a real poll interval pass while the v5 release still needs the peer.
  // Delaying reconciliation does not touch the open mTLS notice connection.
  const healthy = await holdSync();
  await delay(2 * pollseconds * 1000);
  assertEquals(noticeEnded.released, false);
  held = undefined;
  healthy.resume();
  const { status, body } = await healthy.result;
  assertEquals(status, 200, `healthy Home sync: ${JSON.stringify(body)}`);
  assert(typeof body.next_batch === 'string');

  const cut = await holdSync();
  await transport.close();
  await watchdog(noticeEnded.wait, 'real mTLS notice connection closes');
  // The pending client must wake before the held reconciliation can report
  // any network failure.
  const unavailable = await cut.result;
  assertEquals(unavailable, {
    status: 503,
    body: { errcode: 'M_UNAVAILABLE', error: 'replica unavailable' },
  });
});

Deno.test('facade roaming sync survives poll jitter and wakes when the poll link is cut', async function facadeSyncPollHealth() {
  await using fixture = new AsyncDisposableStack();
  const pollseconds = 1;
  const { edge, home, revision, transport, connect } =
    await openLiveRoamingPair(
      fixture,
      pollseconds,
      'poll',
    );
  const observations = new FacadeObservations();
  const localpart = 'syncuser';
  const subject = `@${localpart}:${server}`;
  const inboxStream = roamingStream(subject, revision, 5);
  const ready = roamingStream(subject, revision, 6);
  const originalComplete = Journal.prototype.complete;
  const originalReconcile = JournalReconciler.prototype.reconcile;
  let owner: JournalReconciler | undefined;
  let reconciling: ReturnType<typeof originalReconcile> | undefined;
  let held:
    | { pending: ReturnType<typeof latch>; resume: ReturnType<typeof latch> }
    | undefined;
  Journal.prototype.complete = observeJournalCompletion(
    originalComplete,
    (peer, record) => observations.accept({ kind: 'applied', peer, record }),
    () => {},
  );
  JournalReconciler.prototype.reconcile = function holdNextPoll(...args) {
    const gate = held;
    owner = this;
    return reconciling = gate
      ? gate.resume.wait.then(() => originalReconcile.apply(this, args))
      : originalReconcile.apply(this, args);
  };
  observePendingInbox(fixture, inboxStream, () => held?.pending.release());
  fixture.defer(() => {
    Journal.prototype.complete = originalComplete;
    JournalReconciler.prototype.reconcile = originalReconcile;
  });

  const links = await startHomeLinks(home);
  fixture.defer(links.close);
  const { access_token: token } = await registerUser(home.tenant, {
    localpart,
    password,
    deviceId: 'HOME',
  });
  assert(token);
  await watchdog(
    Promise.all([
      ...['home', nodeId].map((source) =>
        observations.applied(ready, (record) => record.source === source)
      ),
      observations.applied(
        `domain:${subject}`,
        (record) => record.source === 'home',
      ),
    ]),
    'both poll-mode ingresses apply roaming readiness',
  );
  const tenant = await edge.grantedTenant();
  assert(tenant);
  const http = await listen({ tenant, server: edge.server, store: edge.store });
  fixture.defer(http.close);
  const client = await connect();

  async function holdSync() {
    const gate = { pending: latch(), resume: latch() };
    const previous = reconciling;
    held = gate;
    fixture.defer(gate.resume.release);
    await previous;
    assert(owner);
    await owner.drain();
    await client.hello();
    const result = http.call('sync?timeout=0', token);
    const settled = latch();
    void result.then(settled.release, settled.release);
    await watchdog(
      Promise.race([
        gate.pending.wait,
        result.then(({ status, body }) => {
          throw new Error(
            `Facade sync before inbox wait: ${status} ${JSON.stringify(body)}`,
          );
        }),
      ]),
      'Facade waits for its exact v5 inbox release',
    );
    return { result, settled, resume: gate.resume.release };
  }

  const after = observations.mark();
  const healthy = await holdSync();
  // The next real reconciliation arrives just after the configured cadence.
  await delay(pollseconds * 1000 + 150);
  held = undefined;
  healthy.resume();
  const { status, body } = await healthy.result;
  assertEquals(status, 200, `healthy Facade sync: ${JSON.stringify(body)}`);
  assert(typeof body.next_batch === 'string');
  const request = await observations.applied(
    inboxStream,
    (record) =>
      record.source === nodeId &&
      (record.payload as Signed<InboxView>).body.fact.kind === 'request',
    after,
  );
  const fact = (request.payload as Signed<InboxView>).body.fact;
  assert(fact.kind === 'request');
  await watchdog(
    observations.applied(inboxStream, (record) => {
      const release = (record.payload as Signed<InboxView>).body.fact;
      return record.source === 'home' && release.kind === 'release' &&
        release.id === fact.id && release.device === fact.device;
    }, after),
    'Facade applies the matching v5 release',
  );

  const cut = await holdSync();
  await transport.close();
  await delay(pollseconds * 1000 + 150);
  assertEquals(cut.settled.released, false, 'still within the delivery window');
  assertEquals(await cut.result, {
    status: 503,
    body: { errcode: 'M_UNAVAILABLE', error: 'replica unavailable' },
  });
});

Deno.test('a new account sends a roaming room event on the active Facade link', async function newAccountRoomSend() {
  await using fixture = new AsyncDisposableStack();
  const tls = await facadeTls();
  fixture.defer(tls.close);
  const facadeConfig = `${tls.dir}/facade.toml`;
  const socket = `${tls.dir}/facade.sock`;
  const bundlefile = `${tls.dir}/bundle.json`;
  const edgeStore = `${tls.dir}/facade-store`;
  await Deno.writeTextFile(
    facadeConfig,
    `[server]\nname="${server}"\nrole="facade"\nport=0\n` +
      `[store]\ndir="${edgeStore}"\n[admin]\nsocket="${socket}"\n` +
      `[media]\nroot="${tls.dir}/facade-media"\n[federation]\nenabled=false\n` +
      `[facade]\nphase="f2"\nnodeid="${nodeId}"\nurl="https://127.0.0.1:0"\nlinkport=0\n` +
      `pairfile="${bundlefile}"\nlinkcert="${tls.dir}/facade.crt"\n` +
      `linkkey="${tls.dir}/facade.key"\nlinkcacerts=["${tls.dir}/ca.crt"]\n` +
      `notify="poll"\npollseconds=2\nreconnectmaxseconds=2\n`,
  );
  const edge = await facadeProcess(
    facadeConfig,
    'facade: link/local admin ready',
  );
  fixture.defer(edge.dispose);
  const url = `https://127.0.0.1:${await edge.port('link')}`;
  const homeConfig = {
    server: { name: server },
    store: { dir: `${tls.dir}/home-store` },
    media: { root: `${tls.dir}/home-media` },
    federation: { enabled: false },
    facade: {
      phase: 'f2' as const,
      nodes: [nodeId],
      url,
      pairfile: bundlefile,
      notify: 'poll' as const,
      pollseconds: 2,
      reconnectmaxseconds: 2,
      linkcert: `${tls.dir}/home.crt`,
      linkkey: `${tls.dir}/home.key`,
      linkcacerts: [`${tls.dir}/ca.crt`],
    },
    lanhttps: { bind: '192.168.90.2' },
  };
  setConfigForTests(homeConfig);
  fixture.defer(() => setConfigForTests({}));
  const home = await openApp();
  fixture.defer(closeApp);
  const homeHttp = await listen(home);
  fixture.defer(homeHttp.close);
  const pairings = new Pairings(
    home.server,
    home.tenant.signer(),
    home.tenant.publicB64,
    tls.homePin,
  );
  const bundle = await pairings.create({
    node: nodeId,
    url,
    facadePin: tls.facadePin,
    expires: Date.now() + 60000,
    required: [...LINK_CAPABILITIES],
  });
  await writeProtectedFile(bundlefile, JSON.stringify(bundle));
  assertEquals(
    (await adminCall(socket, 'facade/initialize')).status,
    200,
  );

  const hello = latch();
  const originalHello = JournalClient.prototype.hello;
  JournalClient.prototype.hello = async function observeCompatibleHello(
    ...args
  ) {
    const result = await originalHello.apply(this, args);
    if (result.roamingReady) hello.release();
    return result;
  };
  fixture.defer(() => {
    JournalClient.prototype.hello = originalHello;
  });
  const homeObservations = new FacadeObservations();
  const missingProof = Promise.withResolvers<LinkError>();
  const errors: LinkError[] = [];
  const originalApply = RoomReplicas.prototype.apply;
  RoomReplicas.prototype.apply = async function observeRoomApply(...args) {
    const [journal, stream] = args;
    const record = await journal.next(nodeId, stream);
    try {
      const applied = await originalApply.apply(this, args);
      if (applied && record) {
        homeObservations.accept({ kind: 'applied', peer: nodeId, record });
      }
      return applied;
    } catch (error) {
      if (
        error instanceof LinkError &&
        error.message === 'room admission evidence missing'
      ) {
        errors.push(error);
        missingProof.resolve(error);
      }
      throw error;
    }
  };
  fixture.defer(() => {
    RoomReplicas.prototype.apply = originalApply;
  });
  const links = await startHomeLinks(home);
  fixture.defer(links.close);
  await watchdog(hello.wait, 'compatible hello on the empty pair');
  // A lost enrollment response can replay completion on the same binding.
  // The already mounted client listener must keep the same roaming owner.
  await enrollLink(pairings, bundle.id, tls.home);
  const homeDb = await home.store.tenant(server);
  assertEquals(await homeDb.query('SELECT localpart FROM users'), []);
  const { user_id: user, access_token: homeToken } = await registerUser(
    home.tenant,
    { localpart: 'newuser', password, deviceId: 'HOME' },
  );
  assert(homeToken);
  const { grant } = await pairings.connection(bundle.id);
  assert(grant);
  const ready = roamingStream(user, grant.body.revision, 6);
  await watchdog(edge.observations.applied(ready), 'Facade applies v6');
  const created = await homeHttp.call('createRoom', homeToken, {});
  assertEquals(created.status, 200, JSON.stringify(created.body));
  const roomId = created.body.room_id;
  assert(typeof roomId === 'string');
  const scope = `room:${roomId}`;
  await watchdog(edge.observations.applied(scope), 'Facade applies room');

  const port = await edge.port('client');
  async function edgeCall(
    path: string,
    method: string,
    body: unknown,
    token?: string,
  ) {
    const response = await fetch(
      `http://127.0.0.1:${port}/_matrix/client/v3/${path}`,
      {
        method,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      },
    );
    return { status: response.status, body: await response.json() };
  }
  const login = await edgeCall('login', 'POST', {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user },
    password,
    device_id: 'EDGE',
    refresh_token: true,
  });
  assertEquals(login.status, 200, JSON.stringify(login.body));
  const edgeToken = login.body.access_token;
  assert(typeof edgeToken === 'string');
  const content = { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'probe' };
  const room = encodeURIComponent(roomId);
  const sent = await edgeCall(
    `rooms/${room}/send/m.room.encrypted/first`,
    'PUT',
    content,
    edgeToken,
  );
  assertEquals(sent.status, 200, JSON.stringify(sent.body));
  const eventId = sent.body.event_id;
  assert(typeof eventId === 'string');
  const applied = await watchdog(
    Promise.race([
      homeObservations.applied(scope, (record) => {
        const manifest = object(object(record.payload).manifest);
        return record.source === nodeId &&
          (manifest.steps as { eventId: string }[]).some((step) =>
            step.eventId === eventId
          );
      }),
      missingProof.promise,
    ]),
    'Home applies the reverse room suffix',
  );
  const delivered = await homeHttp.call(
    `rooms/${room}/event/${encodeURIComponent(eventId)}`,
    homeToken,
  );
  await links.close();
  await edge.stop();
  const store = await openStore({
    dir: edgeStore,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, {
    schemas: { server: serverSchema, tenant: tenantSchema, room: roomSchema },
  });
  fixture.defer(() => store.close());
  const edgeDb = await store.tenant(server);
  const proofs = await edgeDb.query(
    'SELECT proof_json FROM roaming_room_admissions WHERE pairing=? AND grant_revision=? AND event_id=?',
    [bundle.id, grant.body.revision, eventId],
  );
  const receipts = await edgeDb.query(
    'SELECT status FROM roaming_client_receipts WHERE pairing=? AND grant_revision=? AND event_id=?',
    [bundle.id, grant.body.revision, eventId],
  );
  assertEquals({
    applied: applied instanceof LinkError
      ? [applied.status, applied.code, applied.message]
      : true,
    missingProofErrors: errors.length,
    homeStatus: delivered.status,
    admissions: proofs.length,
    receipts: receipts.map(({ status }) => status),
  }, {
    applied: true,
    missingProofErrors: 0,
    homeStatus: 200,
    admissions: 1,
    receipts: ['accepted'],
  });
  assert(!(applied instanceof LinkError));
  assertEquals(
    object(object(applied.payload).admissions)[eventId],
    JSON.parse(String(proofs[0].proof_json)),
  );
  assertEquals(delivered.body.content, content);
  const timeline = await homeHttp.call(
    `rooms/${room}/messages?dir=b`,
    homeToken,
  );
  assertEquals(timeline.status, 200);
  assert(
    (timeline.body.chunk as { event_id: string }[]).some((event) =>
      event.event_id === eventId
    ),
  );
});

Deno.test(
  'roaming public overlay and encrypted to-device sends',
  roamingDeviceOperations,
);

async function roamingDeviceOperations(t: Deno.TestContext) {
  await using fixture = new AsyncDisposableStack();
  const tls = await facadeTls();
  fixture.defer(tls.close);
  const facadeConfig = `${tls.dir}/facade.toml`;
  const facadeSocket = `${tls.dir}/facade.sock`;
  const bundlefile = `${tls.dir}/bundle.json`;
  await Deno.writeTextFile(
    facadeConfig,
    `[server]\nname="${server}"\nrole="facade"\nport=0\n` +
      `[store]\ndir="${tls.dir}/facade-store"\n` +
      `[admin]\nsocket="${facadeSocket}"\n` +
      `[media]\nroot="${tls.dir}/facade-media"\n[federation]\nenabled=false\n` +
      `[facade]\nphase="f2"\nnodeid="${nodeId}"\nurl="https://127.0.0.1:0"\nlinkport=0\n` +
      `linkcert="${tls.dir}/facade.crt"\nlinkkey="${tls.dir}/facade.key"\n` +
      `linkcacerts=["${tls.dir}/ca.crt"]\npollseconds=1\n`,
  );
  const edge = await facadeProcess(
    facadeConfig,
    'facade: link/local admin ready',
  );
  fixture.defer(edge.dispose);
  const url = `https://127.0.0.1:${await edge.port('link')}`;
  assertEquals(
    (await adminCall(facadeSocket, 'facade/initialize')).status,
    200,
  );
  const homeConfig = {
    server: { name: server },
    store: { dir: `${tls.dir}/home-store` },
    media: { root: `${tls.dir}/home-media` },
    federation: { enabled: false },
    facade: {
      phase: 'f2' as const,
      nodes: [nodeId],
      url,
      pairfile: bundlefile,
      pollseconds: 1,
      linkcert: `${tls.dir}/home.crt`,
      linkkey: `${tls.dir}/home.key`,
      linkcacerts: [`${tls.dir}/ca.crt`],
    },
    lanhttps: { bind: '192.168.90.2' },
  };
  setConfigForTests(homeConfig);
  fixture.defer(() => setConfigForTests({}));
  const home = await openApp();
  fixture.defer(closeApp);
  const homeHttp = await listen(home);
  fixture.defer(homeHttp.close);
  const { user_id: user, access_token: homeToken } = await registerUser(
    home.tenant,
    { localpart: 'alice', password, deviceId: 'HOME' },
  );
  assert(homeToken);
  async function signingKey(usage: string) {
    const pair = await generateSigningKeypair() as CryptoKeyPair;
    const publicKey = b64encodeStd(await exportPublicKeyRaw(pair.publicKey));
    const id = 'ed25519:' + publicKey;
    return {
      id,
      privateKey: pair.privateKey,
      json: { user_id: user, usage: [usage], keys: { [id]: publicKey } },
    };
  }
  const master = await signingKey('master');
  const self = await signingKey('self_signing');
  await signJson(self.json, user, master.id, master.privateKey);
  const bootstrap = await homeHttp.call(
    'keys/device_signing/upload',
    homeToken,
    {
      master_key: master.json,
      self_signing_key: self.json,
    },
  );
  assertEquals(bootstrap, { status: 200, body: {} });

  async function deviceKeys(deviceId: string) {
    const pair = await generateSigningKeypair() as CryptoKeyPair;
    const id = 'ed25519:' + deviceId;
    const device = {
      user_id: user,
      device_id: deviceId,
      algorithms: ['m.olm.v1.curve25519-aes-sha2'],
      keys: { [id]: b64encodeStd(await exportPublicKeyRaw(pair.publicKey)) },
      signatures: {},
    };
    await signJson(device, user, id, pair.privateKey);
    return device;
  }
  const homeKeys = await deviceKeys('HOME');
  const edgeKeys = await deviceKeys('EDGE');
  assertEquals(
    (await homeHttp.call('keys/upload', homeToken, {
      device_keys: homeKeys,
    })).status,
    200,
  );

  const hp = new Pairings(
    home.server,
    home.tenant.signer(),
    home.tenant.publicB64,
    tls.homePin,
  );
  const bundle = await hp.create({
    node: nodeId,
    url,
    facadePin: tls.facadePin,
    expires: Date.now() + 60000,
    required: [...LINK_CAPABILITIES],
  });
  await writeProtectedFile(bundlefile, JSON.stringify(bundle));
  assertEquals(
    (await adminCall(facadeSocket, 'facade/accept', { bundlefile }))
      .status,
    200,
  );
  function readyRecord(record: LinkRecord) {
    return record.type === 'roaming' && record.version === 6 &&
      record.stream.endsWith(`:${user}`);
  }
  const homeObservations = new FacadeObservations();
  const originalComplete = Journal.prototype.complete;
  Journal.prototype.complete = observeJournalCompletion(
    originalComplete,
    (peer, record) =>
      homeObservations.accept({ kind: 'applied', peer, record }),
    () => {},
  );
  fixture.defer(() => {
    Journal.prototype.complete = originalComplete;
  });
  const links = await startHomeLinks(home);
  fixture.defer(links.close);
  await watchdog(
    Promise.all([
      homeObservations.wait((event) =>
        event.kind === 'applied' && readyRecord(event.record)
      ),
      edge.observations.wait((event) =>
        event.kind === 'applied' && readyRecord(event.record)
      ),
    ]),
    'reciprocal roaming readiness',
  );
  const { grant } = await hp.connection(bundle.id);
  assert(grant);

  const edgePort = await edge.port('client');
  async function edgeCall(
    path: string,
    token?: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
  ) {
    const response = await fetch(
      `http://127.0.0.1:${edgePort}/_matrix/client/v3/${path}`,
      {
        method,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      },
    );
    return { status: response.status, body: await response.json() };
  }
  const login = await edgeCall('login', undefined, {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user: 'alice' },
    password,
    device_id: 'EDGE',
  });
  assertEquals(login.status, 200, JSON.stringify(login.body));
  const edgeToken = login.body.access_token;
  assert(typeof edgeToken === 'string');
  assertEquals(
    (await edgeCall('keys/upload', edgeToken, { device_keys: edgeKeys }))
      .status,
    200,
  );
  await watchdog(
    homeObservations.applied(
      roamingStream(user, grant.body.revision, 3),
      (record) => {
        const cut =
          (record.payload as Signed<{ state: { deviceCut: DeviceCut } }>)
            .body.state.deviceCut;
        return cut.edits.some((edit) =>
          edit.deviceId === 'EDGE' && 'keys' in edit
        );
      },
    ),
    'home applies the facade device key edit',
  );
  const db = await home.store.tenant(server);
  const [replica] = await db.query(
    `SELECT f.node,k.key_json FROM devices d
       JOIN device_keys k USING(localpart,device_id,generation)
       JOIN authority_devices a USING(localpart,device_id,generation)
       JOIN roaming_device_views r ON r.localpart=d.localpart
         AND r.device_id=d.device_id AND r.device_incarnation=a.incarnation
       JOIN authority_facts f ON f.id=a.incarnation
       WHERE r.pairing=? AND d.localpart='alice' AND d.device_id='EDGE'`,
    [bundle.id],
  );
  assert(replica, 'home materialized the active facade device');
  assertEquals(replica.node, nodeId);
  assertEquals(JSON.parse(String(replica.key_json)), edgeKeys);

  for (const keys of [edgeKeys, homeKeys]) {
    await signJson(keys, user, self.id, self.privateKey);
    const upload = await homeHttp.call('keys/signatures/upload', homeToken, {
      [user]: { [keys.device_id]: keys },
    });
    assertEquals(upload, { status: 200, body: { failures: {} } });
  }
  const changes = await db.query(
    `SELECT device_id,generation,json_extract(payload,'$.operation.source') AS source
     FROM e2ee_changes WHERE localpart='alice'
       AND json_type(payload,'$.signatureOperation')='object' ORDER BY pos`,
  );
  assertEquals(changes.map(({ device_id, source }) => [device_id, source]), [
    ['EDGE', null],
    ['HOME', 'home'],
  ]);
  assertEquals(changes[0].generation, 0);
  assert(Number(changes[1].generation) > 0);

  await watchdog(
    edge.observations.fact({
      peer: 'home',
      source: 'home',
      incarnation: bundle.id,
      stream: `signatures:${user}`,
    }, (record) => {
      const { operation } = (record.payload as Signed<{
        operation: SignatureOperation;
      }>).body;
      return operation.target.id === 'EDGE';
    }),
    'facade applies the verified device signature overlay',
  );
  const query = { device_keys: { [user]: ['EDGE'] } };
  for (
    const result of [
      await homeHttp.call('keys/query', homeToken, query),
      await edgeCall('keys/query', edgeToken, query),
    ]
  ) {
    assertEquals(result.status, 200, JSON.stringify(result.body));
    const devices = result.body.device_keys as Record<
      string,
      Record<string, Json>
    >;
    assertEquals(devices[user]?.EDGE?.signatures, edgeKeys.signatures);
  }

  const type = 'm.room.encrypted';
  const path = `sendToDevice/${type}/room-key`;
  const content = {
    algorithm: 'm.olm.v1.curve25519-aes-sha2',
    ciphertext: { recipient: { body: 'opaque', type: 0 } },
  };
  for (
    const { name, call, sender, target, device } of [
      {
        name: 'Home',
        call: homeHttp.call,
        sender: edgeToken,
        target: homeToken,
        device: 'HOME',
      },
      {
        name: 'Facade',
        call: edgeCall,
        sender: homeToken,
        target: edgeToken,
        device: 'EDGE',
      },
    ]
  ) {
    await t.step(
      `roaming sendToDevice at ${name}`,
      async function sendAcrossIngress() {
        const body = { messages: { [user]: { [device]: content } } };
        const accepted = { status: 200, body: {} };
        assertEquals(await call(path, sender, body, 'PUT'), accepted);
        assertEquals(await call(path, sender, body, 'PUT'), accepted);
        const delivered = await call('sync?timeout=0', target);
        assertEquals(delivered.status, 200, JSON.stringify(delivered.body));
        assertEquals(delivered.body.to_device, {
          events: [{ sender: user, type, content }],
        });
      },
    );
  }
  await t.step(
    'deleted roaming device cannot retry a to-device send',
    async function rejectDeletedSender() {
      const retired = edge.observations.applied(
        roamingStream(user, grant.body.revision, 3),
        (record) => {
          const { state } = (record.payload as Signed<{
            state: { authority: { facts: AuthorityFact[] } };
          }>).body;
          return state.authority.facts.some((fact) =>
            fact.kind === 'delete' && fact.deviceId === 'HOME'
          );
        },
      );
      await deleteDevices(home.tenant, 'alice', ['HOME']);
      await watchdog(retired, 'Facade applies Home device deletion');
      const deleted = await edgeCall(path, homeToken, {
        messages: { [user]: { EDGE: content } },
      }, 'PUT');
      assertEquals(deleted.status, 401, JSON.stringify(deleted.body));
      assertEquals(deleted.body.errcode, 'M_UNKNOWN_TOKEN');
    },
  );
}
