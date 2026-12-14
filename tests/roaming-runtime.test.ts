import { assert, assertEquals } from '@std/assert';
import { closeApp, openApp } from '#engine/app.ts';
import { setConfigForTests } from '#engine/config.ts';
import { JournalClient } from '#engine/facade/client.ts';
import { startHomeLinks } from '#engine/facade/home.ts';
import { Journal } from '#engine/facade/journal.ts';
import { enrollLink } from '#engine/facade/link.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import {
  EMPTY_CUT,
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  roamingStream,
} from '#engine/facade/protocol.ts';
import {
  RoamingRuntime,
  selectAppliedAuthExports,
} from '#engine/facade/roaming-runtime.ts';
import { openFacadeRuntime } from '#engine/facade/runtime.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { registerUser } from '#engine/tenant/users.ts';
import { facadeTls } from './support/facade-tls.ts';
import { latch, watchdog } from './support/ordering.ts';
import { listen, password } from './support/roaming-http.ts';
import { nodeId, server, withPair } from './support/roaming-pair.ts';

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

Deno.test('new account roams after the active facade applies its auth export', async function newAccountRoaming() {
  const tls = await facadeTls();
  const configFor = (side: 'home' | 'facade', url: string) => ({
    server: { name: server, role: side },
    store: { dir: `${tls.dir}/${side}-store` },
    media: { root: `${tls.dir}/${side}-media` },
    federation: { enabled: false },
    facade: {
      phase: 'f2',
      nodeid: nodeId,
      nodes: side === 'home' ? [nodeId] : [],
      url,
      notify: 'websocket',
      // Let the real writers and link notices progress without periodic scans.
      pollseconds: 3600,
      reconnectmaxseconds: 3600,
      replicatecredentials: true,
      linkcert: `${tls.dir}/${side}.crt`,
      linkkey: `${tls.dir}/${side}.key`,
      linkcacerts: [`${tls.dir}/ca.crt`],
    },
    lanhttps: { bind: side === 'home' ? '192.168.90.2' : '' },
  });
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
    setConfigForTests(configFor('facade', transport.url));
    edge = await openFacadeRuntime();
    await edge.initialize();
    setConfigForTests(configFor('home', transport.url));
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
