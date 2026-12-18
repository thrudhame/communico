import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { adminCall } from '#tests/admin-client.ts';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';
import { facadeProcess } from '#tests/helpers/facade-process.ts';
import { facadeTls } from '#tests/support/facade-tls.ts';
import { createBackup } from '#engine/backup/bundle.ts';
import { loadConfig } from '#engine/config.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { connectBrowser, until } from './browser.ts';
import {
  waitForDestinationCustody,
  waitForRetainedRoomApplication,
} from './custody.ts';

const [root, element] = Deno.args;
const python = join(root, 'venv/bin/python');
const password = crypto.randomUUID();
const oldText = 'Stock fixture: archived history';
const localText = 'Stock fixture: Alice wrote with home away';
const successorText = 'Stock fixture: Alice wrote after enrollment';
const roomName = 'Stock restore proof';
const node = 'edge';
const ip = '127.0.0.1';
const peerIp = '127.0.0.2';
const schemas = {
  room: roomSchema,
  server: serverSchema,
  tenant: tenantSchema,
};

async function command(
  bin: string,
  args: string[],
  env?: Record<string, string>,
) {
  const result = await new DiagnosticCommand(bin, {
    args,
    env,
    stdout: 'piped',
    stderr: 'piped',
  }).output();
  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout);
}

function owned(bin: string, args: string[]) {
  const child = new DiagnosticCommand(bin, {
    args,
    cwd: root,
  }).spawn();
  const diagnostics = child.output().then((result) =>
    new TextDecoder().decode(result.stderr)
  );
  let exited = false;
  const status = child.status.then((result) => {
    exited = true;
    return result;
  });
  return {
    async check() {
      if (exited) throw new Error(`${bin} exited: ${await diagnostics}`);
    },
    async stop() {
      if (!exited) child.kill('SIGTERM');
      await status;
      return await diagnostics;
    },
  };
}

function candidatePort(hostname = ip) {
  const listener = Deno.listen({ hostname, port: 0 });
  const port = listener.addr.port;
  listener.close();
  return port;
}

type Event = { event_id: string; content: { body?: string }; sender: string };
async function matrix(
  origin: string,
  path: string,
  method = 'GET',
  body?: unknown,
  token?: string,
) {
  const response = await fetch(`${origin}/_matrix/client/v3/${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return {
    ok: response.ok,
    status: response.status,
    body: await response.json(),
  };
}

async function request(...args: Parameters<typeof matrix>) {
  const result = await matrix(...args);
  assert(
    result.ok,
    `${args[2] ?? 'GET'} ${args[1]}: ${result.status} ${
      JSON.stringify(result.body)
    }`,
  );
  return result.body;
}

async function register(origin: string, username: string) {
  const input = { username, password, inhibit_login: false };
  const initial = await matrix(origin, 'register', 'POST', input);
  assertEquals(initial.status, 401);
  return await request(origin, 'register', 'POST', {
    ...input,
    auth: { type: 'm.login.dummy', session: initial.body.session },
  });
}

async function admin(socket: string, name: string, body?: unknown) {
  const result = await adminCall(socket, name, body);
  assertEquals(result.status, 200, JSON.stringify(result.body));
  return result.body.result;
}

const tls = await facadeTls();
const ca = join(tls.dir, 'ca.crt');
type Side = 'home' | 'old' | 'fresh';
const file = (side: Side) => join(root, `${side}.toml`);
const socket = (side: Side) => join(root, `${side}.sock`);
const originalBundle = join(root, 'old-pair.json');
const freshBundle = join(root, 'new-pair.json');
const archive = join(root, 'cut');
const origin = (port: number) => `http://${ip}:${port}`;
function settings(side: Side) {
  const defaultsPath = 'defaults/communico.toml';
  const configPath = file(side);
  return {
    ...loadConfig({ defaultsPath, configPath, env: {} }),
    defaultsPath,
    configPath,
  };
}

async function config(
  side: Side,
  server: string,
  publicPort: number,
  federationPort: number,
  edgeLink: number,
  pairfile?: string,
) {
  const role = side === 'home' ? 'home' : 'facade';
  const key = join(tls.dir, role);
  await Deno.writeTextFile(
    file(side),
    `[server]\nname="${server}"\nrole="${role}"\nport=${publicPort}\n` +
      `[store]\ndir="${join(root, side)}"\n[media]\nroot="${
        join(root, `${side}-media`)
      }"\n` +
      `[admin]\nsocket="${socket(side)}"\n` +
      `[federation]\nenabled=true\nport=${federationPort}\ncert="${key}.crt"\nkey="${key}.key"\ncacerts=["${ca}"]\n` +
      `[facade]\nphase="f2"\nnodeid="${node}"\nurl="https://${ip}:${edgeLink}"\nlinkport=0\npollseconds=1\nreconnectmaxseconds=1\n` +
      `linkcert="${key}.crt"\nlinkkey="${key}.key"\nlinkcacerts=["${ca}"]\n` +
      (role === 'home' ? `nodes=["${node}"]\npairfile="${pairfile}"\n` : ''),
  );
}

async function snapshot() {
  const original = settings('old');
  const store = await openStore(original.config.store, { schemas });
  try {
    await createBackup(store, archive, original);
  } finally {
    await store.close();
  }
}

function listener(side: Side) {
  return facadeProcess(
    file(side),
    side === 'home' ? 'federation: enabled' : 'facade: link/local admin ready',
  );
}

const mime: Record<string, string> = {
  html: 'text/html',
  js: 'text/javascript',
  css: 'text/css',
  json: 'application/json',
  svg: 'image/svg+xml',
  wasm: 'application/wasm',
};

function elementSite(trust: Deno.HttpClient) {
  let matrixPort: number | undefined;
  let federationPort: number | undefined;
  const history = new Set<string>();
  const matrixStatuses = new Set<string>();
  const browserSessions: {
    access_token: string;
    user_id: string;
    device_id: string;
  }[] = [];
  const site = Deno.serve({
    hostname: ip,
    port: 0,
    ...tls.facade,
    onListen() {},
  }, async (incoming) => {
    const url = new URL(incoming.url);
    const path = url.pathname;
    const publicOrigin = `https://localhost:${url.port}`;
    const discovery = {
      'm.homeserver': {
        base_url: publicOrigin,
        server_name: `localhost:${url.port}`,
      },
      'io.element.e2ee': { force_disable: true },
    };
    if (path === '/.well-known/matrix/client') {
      matrixStatuses.add(`GET ${path}: 200`);
      return Response.json(discovery, {
        headers: { 'access-control-allow-origin': '*' },
      });
    }
    if (path.startsWith('/_matrix/')) {
      try {
        const federation = path.startsWith('/_matrix/federation/') ||
          path.startsWith('/_matrix/key/');
        const port = federation ? federationPort : matrixPort;
        if (!port) return new Response(null, { status: 502 });
        const upstream = federation ? `https://${ip}:${port}` : origin(port);
        const response = await fetch(
          new Request(`${upstream}${path}${url.search}`, incoming),
          {
            client: trust,
            redirect: 'manual',
          },
        );
        matrixStatuses.add(`${incoming.method} ${path}: ${response.status}`);
        if (!response.ok && path === '/_matrix/client/v3/sync') {
          const failure = await response.clone().json();
          matrixStatuses.add(
            `sync ${
              url.searchParams.has('since') ? 'incremental' : 'initial'
            }: ${failure.errcode} ${failure.error}`,
          );
        }
        if (
          response.ok && path.endsWith('/login') && incoming.method === 'POST'
        ) {
          browserSessions.push(await response.clone().json());
        }
        if (
          response.ok && path.endsWith('/messages') &&
          url.searchParams.get('dir') === 'b'
        ) {
          const page = await response.clone().json();
          for (const event of page.chunk ?? []) history.add(event.event_id);
        }
        return response;
      } catch (error) {
        if (!(error instanceof TypeError || error instanceof DOMException)) {
          throw error;
        }
        return new Response(null, { status: 502 });
      }
    }
    if (path === '/config.json') {
      return Response.json({
        default_server_config: discovery,
        enable_client_well_known_lookups: true,
        disable_custom_urls: true,
        disable_guests: true,
        disable_3pid_login: true,
        // This cleartext-only fixture intentionally does not set up cross-signing.
        force_verification: false,
        brand: 'Element',
        show_labs_settings: false,
        room_directory: { servers: [] },
      });
    }
    const asset = path === '/' ? '/index.html' : path;
    try {
      const file = await Deno.open(element + asset, { read: true });
      return new Response(file.readable, {
        headers: {
          'content-type': mime[asset.split('.').at(-1)!] ??
            'application/octet-stream',
        },
      });
    } catch (error) {
      if (
        !(error instanceof Deno.errors.NotFound ||
          error instanceof Deno.errors.IsADirectory)
      ) throw error;
      return new Response(null, { status: 404 });
    }
  });
  function routeTo(client: number, federation: number) {
    matrixPort = client;
    federationPort = federation;
  }
  const server = `localhost:${site.addr.port}`;
  return {
    site,
    history,
    browserSessions,
    matrixStatuses,
    routeTo,
    server,
    url: `https://${server}`,
  };
}

async function peerConfig(name: string, port: number, fixtureServer: string) {
  const path = join(root, 'synapse.json');
  await Deno.writeTextFile(
    path,
    JSON.stringify({
      server_name: name,
      report_stats: false,
      database: { name: 'sqlite3', args: { database: join(root, 'peer.db') } },
      signing_key_path: join(root, 'peer.signing.key'),
      media_store_path: join(root, 'peer-media'),
      tls_certificate_path: join(tls.dir, 'home.crt'),
      tls_private_key_path: join(tls.dir, 'home.key'),
      federation_custom_ca_list: [ca],
      ip_range_whitelist: [`${ip}/32`, '::1/128'],
      federation_domain_whitelist: [fixtureServer],
      trusted_key_servers: [],
      enable_registration: true,
      enable_registration_without_verification: true,
      listeners: [{
        port,
        bind_addresses: [peerIp],
        tls: true,
        type: 'http',
        resources: [{ names: ['client', 'federation'], compress: false }],
      }],
    }),
  );
  await command(python, [
    '-m',
    'synapse.app.homeserver',
    '-c',
    path,
    '--generate-keys',
  ]);
  return owned(python, ['-m', 'synapse.app.homeserver', '-c', path]);
}

async function peerStoredIds(room: string, text: string): Promise<string[]> {
  return JSON.parse(
    await command(python, [
      '-c',
      `
import json, sqlite3, sys
path, room, text = sys.argv[1:]
with sqlite3.connect('file:' + path + '?mode=ro', uri=True) as conn:
    rows = conn.execute('SELECT event_id, json FROM event_json WHERE room_id=?', (room,))
    print(json.dumps([event_id for event_id, body in rows
                      if json.loads(body).get('content', {}).get('body') == text]))
`,
      join(root, 'peer.db'),
      room,
      text,
    ]),
  );
}

async function run() {
  let old: Awaited<ReturnType<typeof listener>> | undefined;
  let home: typeof old;
  let fresh: typeof old;
  let peer: Awaited<ReturnType<typeof peerConfig>> | undefined;
  let browserJob: ReturnType<typeof owned> | undefined;
  let browser: Awaited<ReturnType<typeof connectBrowser>> | undefined;
  let web: ReturnType<typeof elementSite> | undefined;
  let failed = true;
  const trust = Deno.createHttpClient({
    caCerts: [await Deno.readTextFile(ca)],
  });
  try {
    const fedPort = candidatePort();
    // Stock Synapse applies the loopback allowlist to DNS results, not IP
    // literals in server names. localhost resolves entirely inside the CT.
    web = elementSite(trust);
    const server = web.server;
    await config('old', server, 0, fedPort, 0);
    old = await listener('old');
    const oldLink = await old.port('link');
    await admin(socket('old'), 'facade/initialize', {});
    await config('home', server, 0, 0, oldLink, originalBundle);
    home = await listener('home');
    const homeUrl = origin(await home.port('client'));
    const alice = await register(homeUrl, 'alice');
    const bob = await register(homeUrl, 'bob');
    const retired = (await admin(socket('home'), 'facade/pair', {
      node,
      url: `https://${ip}:${oldLink}`,
      facadePin: tls.facadePin,
      expires: Date.now() + 600_000,
      bundlefile: originalBundle,
    })).id;
    await admin(socket('old'), 'facade/accept', { bundlefile: originalBundle });
    const matrixPort = await old.port('client');
    const edgeUrl = origin(matrixPort);
    web.routeTo(matrixPort, fedPort);
    console.log('Old facade enrolled with live client listener');

    const { room_id: room } = await request(homeUrl, 'createRoom', 'POST', {
      name: roomName,
      preset: 'public_chat',
      room_version: '11',
    }, alice.access_token);
    const roomPath = `rooms/${encodeURIComponent(room)}`;
    await request(homeUrl, `${roomPath}/join`, 'POST', {}, bob.access_token);
    const send = async (
      base: string,
      key: string,
      text: string,
      token: string,
    ) =>
      (await request(base, `${roomPath}/send/m.room.message/${key}`, 'PUT', {
        msgtype: 'm.text',
        body: text,
      }, token)).event_id as string;
    const peerPort = candidatePort(peerIp);
    const peerName = `${peerIp}:${peerPort}`;
    peer = await peerConfig(peerName, peerPort, server);
    const peerUrl = `https://${peerName}`;
    // Stock Synapse's listener verifies against the fixture-local CA from this
    // driver too. This client is not shared with Chromium or the roles.
    const peerFetch = async (
      path: string,
      method = 'GET',
      body?: unknown,
      token?: string,
    ) => {
      const response = await fetch(`${peerUrl}/_matrix/client/${path}`, {
        client: trust,
        method,
        signal: AbortSignal.timeout(30_000),
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await response.json();
      assert(
        response.ok,
        `Synapse ${path}: ${response.status} ${JSON.stringify(json)}`,
      );
      return json;
    };
    await until('stock Synapse listener', async () => {
      await peer!.check();
      try {
        return await peerFetch('versions');
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
      }
    });
    const peerUser = await peerFetch('v3/register', 'POST', {
      username: 'peer',
      password,
      auth: { type: 'm.login.dummy' },
    });
    await peerFetch(
      `v3/join/${encodeURIComponent(room)}?via=${encodeURIComponent(server)}`,
      'POST',
      {},
      peerUser.access_token,
    );
    console.log('Stock Synapse joined the room over TLS federation');
    // The facade can confirm send_join before home projects that membership.
    // Home's first send must capture the peer in the room's destination set.
    await until('home projects Synapse join', async function homeSeesJoin() {
      const { joined } = await request(
        homeUrl,
        `${roomPath}/joined_members`,
        'GET',
        undefined,
        alice.access_token,
      );
      return Object.hasOwn(joined, peerUser.user_id);
    });

    const verifyPeer = async (text: string, id: string) => {
      const ids = await until('Synapse stored ' + text, async () => {
        const stored = await peerStoredIds(room, text);
        return stored.length && stored;
      });
      assertEquals(ids, [id]);
      const event: Event = await peerFetch(
        `v3/${roomPath}/event/${encodeURIComponent(id)}`,
        'GET',
        undefined,
        peerUser.access_token,
      );
      assertEquals([event.event_id, event.sender, event.content.body], [
        id,
        alice.user_id,
        text,
      ]);
    };
    const oldId = await send(homeUrl, 'archived', oldText, alice.access_token);
    await verifyPeer(oldText, oldId);
    let lastId = oldId;
    for (let i = 0; i < 34; i++) {
      const text = `Archived filler ${i}`;
      lastId = await send(homeUrl, `filler-${i}`, text, alice.access_token);
      await verifyPeer(text, lastId);
    }
    const auth = async (name: string) =>
      await until(`${name} login on old facade`, async () => {
        const result = await matrix(edgeUrl, 'login', 'POST', {
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user: name },
          password,
        });
        if (result.status === 503) return;
        assert(
          result.ok,
          `old facade login: ${result.status} ${result.body.errcode}`,
        );
        return result.body.access_token as string;
      });
    const aliceEdge = await auth('alice');
    await until(
      'archived room tail on old facade',
      async () =>
        (await matrix(
          edgeUrl,
          `${roomPath}/event/${encodeURIComponent(lastId)}`,
          'GET',
          undefined,
          aliceEdge,
        )).ok,
    );

    const profile = join(root, 'chromium');
    // Trust only this fixture's ephemeral TLS public key in this browser.
    const spki = btoa(
      String.fromCharCode(...Uint8Array.fromHex(tls.facadePin)),
    );
    browserJob = owned('chromium', [
      '--headless',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--disable-background-networking',
      '--disable-breakpad',
      '--disable-crash-reporter',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
      '--window-size=1280,960',
      `--ignore-certificate-errors-spki-list=${spki}`,
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ]);
    browser = await connectBrowser(profile);
    await browser.login(web.url, 'bob', password);
    const bobSession = await until(
      'Element password login',
      () => Promise.resolve(web!.browserSessions[0]),
    );
    assertEquals(bobSession.user_id, bob.user_id);
    await browser.openRoom(roomName);
    await browser.rendered('Archived filler 33', lastId);
    assert(web.matrixStatuses.has('GET /.well-known/matrix/client: 200'));
    await old.stop();
    old = undefined;
    await snapshot();
    await home.stop();
    home = undefined;
    await config('fresh', server, matrixPort, fedPort, 0);
    // Run the operator command's preparation task separately so the fixture
    // owns and observes the replacement listener for its entire lifetime.
    await command(Deno.execPath(), [
      'task',
      'facade-restore',
      '--',
      archive,
      '--fenced',
    ], {
      COMMUNICO_CONFIG: file('fresh'),
    });
    fresh = await listener('fresh');
    assertEquals(await fresh.port('client'), matrixPort);
    assertEquals((await admin(socket('fresh'), 'status')).enrolled, false);

    const localId = await send(edgeUrl, 'local', localText, aliceEdge);
    await verifyPeer(localText, localId);
    console.log(
      `Stock Synapse sees local event ${localId} while home is stopped`,
    );
    const initial = await matrix(
      edgeUrl,
      'sync?timeout=0',
      'GET',
      undefined,
      bobSession.access_token,
    );
    assert(
      initial.ok,
      `Bob's independent initial sync: ${initial.status} ${initial.body.errcode} ${initial.body.error}`,
    );
    assert(
      (initial.body.rooms?.join?.[room]?.timeline?.events ?? []).some((
        event: Event,
      ) => event.event_id === localId),
      'the restored facade serves the event to Bob in initial sync',
    );
    // Reopen the stock app after the old HTTP listener drained, using the same
    // profile and credentials rather than a new login or a fabricated cursor.
    await browser.call('Page.reload', { ignoreCache: true });
    await browser.rendered(localText, localId);
    console.log(
      `Before enrollment: Element and stock Synapse saw ${localId} once`,
    );

    await admin(socket('fresh'), 'facade/initialize', {});
    const freshLink = await fresh.port('link');
    await config('home', server, 0, 0, freshLink, freshBundle);
    home = await listener('home');
    const replacement = JSON.parse(
      await command('sh', [
        'communico',
        'home',
        'replace',
        retired,
        archive,
        node,
        `https://${ip}:${freshLink}`,
        tls.facadePin,
        String(Date.now() + 600_000),
        freshBundle,
        '--fenced',
      ], { COMMUNICO_CONFIG: file('home') }),
    );
    await admin(socket('fresh'), 'facade/accept', { bundlefile: freshBundle });
    await until(
      'home confirms replacement pairing',
      async () =>
        (await admin(socket('home'), 'facade/status')).some((
          pair: { id: string; state: string },
        ) => pair.id === replacement.id && pair.state === 'paired'),
    );
    assertEquals((await admin(socket('fresh'), 'status')).enrolled, true);
    const newHome = origin(await home.port('client'));
    await waitForRetainedRoomApplication(
      home.observations,
      node,
      room,
      localId,
      AbortSignal.timeout(180_000),
    );
    await until(
      'home replays the local event',
      async () =>
        (await matrix(
          newHome,
          `${roomPath}/event/${encodeURIComponent(localId)}`,
          'GET',
          undefined,
          alice.access_token,
        )).ok,
    );
    for (const [side, url] of [['home', newHome], ['replacement', edgeUrl]]) {
      for (
        const path of [
          'account/whoami',
          'sync?timeout=0',
          `user/${encodeURIComponent(bob.user_id)}/account_data/m.direct`,
        ]
      ) {
        const { status, body } = await matrix(
          url,
          path,
          'GET',
          undefined,
          bobSession.access_token,
        );
        const label = `${side} ${path}`;
        assertEquals(
          [status, body.errcode, body.soft_logout],
          [401, 'M_UNKNOWN_TOKEN', undefined],
          label,
        );
        assert(!Object.hasOwn(body, 'soft_logout'), label);
      }
    }
    const homeSession = await matrix(
      edgeUrl,
      'account/whoami',
      'GET',
      undefined,
      bob.access_token,
    );
    assertEquals(homeSession.status, 503);
    assertEquals(homeSession.body.errcode, 'M_UNAVAILABLE');
    const successor = await send(
      newHome,
      'successor',
      successorText,
      alice.access_token,
    );
    // Element can prefetch backwards as soon as the room opens. Count only
    // post-replacement history reads, including those before the first wheel.
    web.history.clear();
    await browser.call('Page.reload', { ignoreCache: true });
    await browser.signInAfterReplacement('bob', password);
    const newSession = await until(
      'Element signs in on the replacement',
      () => Promise.resolve(web!.browserSessions[1]),
    );
    assertEquals(newSession.user_id, bobSession.user_id);
    assert(newSession.access_token !== bobSession.access_token);
    assert(
      newSession.device_id && newSession.device_id !== bobSession.device_id,
    );
    await browser.openRoom(roomName);
    await browser.rendered(successorText, successor);
    await browser.rendered(localText, localId);
    assertEquals(
      web.browserSessions.length,
      2,
      'Element signed in again in the original profile',
    );
    const event = await request(
      edgeUrl,
      `${roomPath}/event/${encodeURIComponent(localId)}`,
      'GET',
      undefined,
      newSession.access_token,
    );
    assertEquals([event.event_id, event.sender, event.content.body], [
      localId,
      alice.user_id,
      localText,
    ]);
    const afterSeal = await request(
      edgeUrl,
      `sync?since=${encodeURIComponent(initial.body.next_batch)}`,
      'GET',
      undefined,
      newSession.access_token,
    );
    const gap = afterSeal.rooms.join[room];
    assertEquals(gap.timeline.limited, true);
    assert(
      gap.state.events.some((event: { type: string }) =>
        event.type === 'm.room.create'
      ),
    );
    assertEquals(
      gap.timeline.events.filter((event: Event) => event.event_id === localId)
        .length,
      1,
    );
    assert(afterSeal.next_batch !== initial.body.next_batch);
    assertEquals(
      (await browser.tiles(oldText)).some((tile) => tile.visible),
      false,
      'old marker is not initially visible',
    );
    await browser.pageBack(oldText);
    await browser.rendered(oldText, oldId);
    assert(
      web.history.has(oldId),
      'Element fetched the old marker using backwards /messages',
    );
    // Home accepted the successor while the replacement could still be
    // replaying this destination's retained custody. Start the Synapse check
    // only after the replacement applies the control that clears that lane.
    await waitForDestinationCustody(
      fresh.observations,
      replacement.id,
      retired,
      peerName,
      AbortSignal.timeout(180_000),
    );
    await verifyPeer(successorText, successor);
    await verifyPeer(localText, localId);
    console.log(
      `After enrollment: Element kept ${localId} once and paged to ${oldId}; stock Synapse stored ${localId} once`,
    );
    failed = false;
  } finally {
    browser?.close();
    const cleanups = await Promise.allSettled([
      browserJob?.stop(),
      peer?.stop(),
      web?.site.shutdown(),
      old?.stop().finally(() => old?.dispose()),
      home?.stop().finally(() => home?.dispose()),
      fresh?.stop().finally(() => fresh?.dispose()),
    ]);
    trust.close();
    if (failed) {
      if (web) {
        console.error('Element Matrix responses:', [...web.matrixStatuses]);
      }
      for (const [side, job] of Object.entries({ old, home, fresh })) {
        if (job) {
          console.error(
            side,
            (await Deno.readTextFile(join(job.diagnostics.dir, 'stderr.log')))
              .slice(-2500),
          );
        }
      }
    }
    for (const [index, result] of cleanups.entries()) {
      if (result.status === 'rejected') console.error(result.reason);
      else if (failed && index < 2 && result.value) {
        console.error(result.value.slice(-4000));
      }
    }
    assert(
      cleanups.every((result) => result.status === 'fulfilled'),
      'fixture cleanup',
    );
  }
}

await run();
