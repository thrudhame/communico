import { assertEquals } from '@std/assert';
import { adminCall } from './admin-client.ts';
import {
  type FacadeObservation,
  facadeProcess,
} from './helpers/facade-process.ts';
import { fixtureLink } from './helpers/fixture-listeners.ts';
import { facadeTls } from './support/facade-tls.ts';
import {
  b64encodeStd,
  exportPublicKeyRaw,
  generateSigningKeypair,
  signJson,
} from '#engine/signing-primitives.js';
import { startFakeServer } from './federation/fake-server.ts';
import { openStore } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { createBackup } from '#engine/backup/bundle.ts';
import { restoreBackup } from '#engine/backup/restore.ts';
import { loadConfig } from '#engine/config.ts';
import type { FallbackFact } from '#engine/tenant/fallback-publications.ts';
import type { LinkRecord } from '#engine/facade/protocol.ts';

function homeSpare(id: string) {
  return (record: LinkRecord) => {
    if (record.type !== 'device-fallback') return false;
    const { fact } = (record.payload as { body: { fact: FallbackFact } }).body;
    // The observation scope checks the link incarnation. The body carries
    // the distinct home device authority incarnation.
    return fact.kind === 'publication' && fact.deviceId === 'HOME' &&
      fact.spare?.id === id;
  };
}

Deno.test('07-fallback: facade claims a home spare while home is stopped', async (t) => {
  await using fixture = new AsyncDisposableStack();
  const tls = await facadeTls();
  fixture.defer(tls.close);
  const file = (side: string) => `${tls.dir}/${side}.toml`;
  const socket = (side: string) => `${tls.dir}/${side}.sock`;
  const bundlefile = `${tls.dir}/bundle.json`;
  const server = 'logical.test', node = 'edge_a', user = `@owner:${server}`;
  const credentials = { username: 'owner', password: 'spare-password' };
  const pair = await generateSigningKeypair() as CryptoKeyPair;
  const signing = 'ed25519:HOME';
  const publicKey = () =>
    b64encodeStd(crypto.getRandomValues(new Uint8Array(32)));
  const device = {
    user_id: user,
    device_id: 'HOME',
    algorithms: ['m.olm.v1.curve25519-aes-sha2'],
    keys: {
      [signing]: b64encodeStd(await exportPublicKeyRaw(pair.publicKey)),
      'curve25519:HOME': publicKey(),
    },
  };
  const spare = { key: publicKey(), fallback: true };
  const once = { key: publicKey() };
  for (const json of [device, spare, once]) {
    await signJson(json, user, signing, pair.privateKey);
  }
  const spareId = 'signed_curve25519:home-spare',
    onceId = 'signed_curve25519:home-once';
  async function client(
    port: number,
    path: string,
    body: unknown,
    token?: string,
    prefix = 'v3',
    method = body === undefined ? 'GET' : 'POST',
  ) {
    const response = await fetch(
      `http://127.0.0.1:${port}/_matrix/client/${prefix}/${path}`,
      {
        method,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );
    return { status: response.status, body: await response.json() };
  }
  let home: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  let edge: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  let remote: Awaited<ReturnType<typeof startFakeServer>> | undefined;
  const tlsClient = Deno.createHttpClient({ caCerts: tls.facade.ca });
  fixture.defer(() => tlsClient.close());
  const post = client;
  try {
    for (const side of ['home', 'facade']) {
      await Deno.writeTextFile(
        file(side),
        `[server]\nname="${server}"\nrole="${side}"\nport=0\n` +
          `[store]\ndir="${tls.dir}/${side}-store"\n` +
          `[admin]\nsocket="${socket(side)}"\n` +
          `[media]\nroot="${tls.dir}/${side}-media"\n` +
          `[encryption]\nallowunencryptedcreation=true\n` +
          `[federation]\nenabled=true\nport=0\ncert="${tls.dir}/${side}.crt"\nkey="${tls.dir}/${side}.key"\ncacerts=["${tls.dir}/ca.crt"]\n` +
          `[facade]\nphase="f2"\nnodeid="${node}"\nurl="https://127.0.0.1:0"\nlinkport=0\nlinkcert="${tls.dir}/${side}.crt"\nlinkkey="${tls.dir}/${side}.key"\nlinkcacerts=["${tls.dir}/ca.crt"]\npollseconds=1\nreconnectmaxseconds=1\n` +
          (side === 'home'
            ? `nodes=["${node}"]\npairfile="${bundlefile}"\n`
            : ''),
      );
    }
    edge = await facadeProcess(
      file('facade'),
      'facade: link/local admin ready',
    );
    const linkPort = await edge.port('link');
    await fixtureLink(file('home'), linkPort);
    assertEquals(
      (await adminCall(socket('facade'), 'facade/initialize')).status,
      200,
    );
    home = await facadeProcess(file('home'), 'federation: enabled');
    const homePort = await home.port('client');
    const pending = await post(homePort, 'register', {
      ...credentials,
      device_id: 'HOME',
    });
    assertEquals(pending.status, 401);
    const enrolled = await post(homePort, 'register', {
      ...credentials,
      device_id: 'HOME',
      auth: { type: 'm.login.dummy', session: pending.body.session },
    });
    assertEquals(enrolled.status, 200);
    assertEquals(enrolled.body.device_id, 'HOME');
    const upload = await post(homePort, 'keys/upload', {
      device_keys: device,
      fallback_keys: { [spareId]: spare },
      one_time_keys: { [onceId]: once },
    }, enrolled.body.access_token);
    assertEquals(upload.status, 200, JSON.stringify(upload));
    const room = await post(
      homePort,
      'createRoom',
      { name: 'Restore' },
      enrolled.body.access_token,
    );
    assertEquals(room.status, 200, JSON.stringify(room));
    const paired = await adminCall(socket('home'), 'facade/pair', {
      node,
      url: `https://127.0.0.1:${linkPort}`,
      facadePin: tls.facadePin,
      expires: Date.now() + 60_000,
      bundlefile,
    });
    assertEquals(paired.status, 200);
    assertEquals(
      (await adminCall(socket('facade'), 'facade/accept', { bundlefile }))
        .status,
      200,
    );
    const homeScopes = [
      'auth',
      'key-bootstrap',
      'devices',
      'domain',
      'public',
    ].map((kind) => `${kind}:${user}`).concat(
      'control',
      'owner-control',
      'directory',
      `room:${room.body.room_id}`,
    );
    for (const stream of homeScopes) {
      await edge.observations.fact({
        peer: 'home',
        source: 'home',
        incarnation: paired.body.result.id,
        stream,
      }, () => true);
    }
    const spareScope = {
      peer: 'home',
      source: 'home',
      incarnation: paired.body.result.id,
      stream: `device-fallback:${user}`,
    };
    await edge.observations.fact(spareScope, homeSpare('home-spare'));
    let edgePort = await edge.port('client');
    const login = await post(edgePort, 'login', {
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: credentials.username },
      password: credentials.password,
      device_id: 'EDGE',
    });
    assertEquals(login.status, 200, JSON.stringify(login));
    const token = login.body.access_token,
      homeToken = enrolled.body.access_token;
    const req = { one_time_keys: { [user]: { HOME: 'signed_curve25519' } } };
    // Home's pool is nonempty across the partition, including after a local
    // OTK claim. The facade can never consume the remaining home OTK.
    const nextOnceId = 'signed_curve25519:next-home-once';
    assertEquals(
      (await post(homePort, 'keys/upload', {
        one_time_keys: { [nextOnceId]: once },
      }, homeToken)).status,
      200,
    );
    assertEquals(
      (await post(homePort, 'keys/claim', req, homeToken)).body.one_time_keys,
      { [user]: { HOME: { [onceId]: once } } },
    );
    const before = await client(
      homePort,
      'sync?timeout=0',
      undefined,
      homeToken,
    );
    assertEquals(before.status, 200);
    assertEquals(before.body.device_unused_fallback_key_types, [
      'signed_curve25519',
    ]);
    const slide = (port: number, pos?: string) =>
      client(
        port,
        'sync?timeout=0' + (pos ? '&pos=' + encodeURIComponent(pos) : ''),
        { conn_id: 'spare', extensions: { e2ee: { enabled: true } } },
        homeToken,
        'unstable/org.matrix.simplified_msc3575',
      );
    const slideBefore = await slide(homePort);
    assertEquals(slideBefore.status, 200);
    assertEquals(
      slideBefore.body.extensions.e2ee.device_unused_fallback_key_types,
      ['signed_curve25519'],
    );
    const keyDocument =
      await (await fetch(`http://127.0.0.1:${edgePort}/_matrix/key/v2/server`))
        .json();
    const peer = remote = await startFakeServer({
      // Home is learned at 127.0.0.1; the facade fetches this peer's key over TLS.
      endpoint: { ip: '127.0.0.2', cert: tls.facade.cert, key: tls.facade.key },
      ourKeyDoc: () => Promise.resolve(keyDocument),
    });
    const federationClaim = async (
      one_time_keys: Record<string, Record<string, string>>,
    ) => {
      const uri = '/_matrix/federation/v1/user/keys/claim';
      const signature = (await peer.sign({
        method: 'POST',
        uri,
        origin: peer.name,
        destination: server,
        content: { one_time_keys },
      })).signatures as Record<string, Record<string, string>>;
      const response = await fetch(
        `https://127.0.0.1:${await edge!.port('federation')}${uri}`,
        {
          client: tlsClient,
          method: 'POST',
          headers: {
            authorization:
              `X-Matrix origin="${peer.name}",destination="${server}",key="${peer.keyId}",sig="${
                signature[peer.name][peer.keyId]
              }"`,
          },
          body: JSON.stringify({ one_time_keys }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      return { status: response.status, body: await response.json() };
    };
    await home.stop();
    const expected = {
      status: 200,
      body: {
        failures: {},
        one_time_keys: { [user]: { HOME: { [spareId]: spare } } },
      },
    };
    const [cs, peerResult] = await Promise.all([
      post(edgePort, 'keys/claim', req, token),
      federationClaim(req.one_time_keys),
    ]);
    assertEquals(
      cs,
      expected,
      'facade must hand out the published home spare, not report it unavailable or consume the home OTK',
    );
    assertEquals(peerResult, {
      status: 200,
      body: { one_time_keys: expected.body.one_time_keys },
    });
    const missing = { one_time_keys: { [user]: { HOME: 'curve25519' } } };
    assertEquals(
      (await post(edgePort, 'keys/claim', missing, token)).body.failures[server]
        .errcode,
      'M_UNAVAILABLE',
    );
    assertEquals(
      (await federationClaim(missing.one_time_keys)).status,
      503,
    );
    assertEquals(await post(edgePort, 'keys/claim', req, token), expected);

    const local = { one_time_keys: { [user]: { EDGE: 'curve25519' } } };
    for (const id of ['z-first', 'a-second']) {
      assertEquals(
        (await post(edgePort, 'keys/upload', {
          one_time_keys: { ['curve25519:' + id]: id },
        }, token)).status,
        200,
      );
    }
    for (const id of ['z-first', 'a-second']) {
      assertEquals(
        (await post(edgePort, 'keys/claim', local, token)).body.one_time_keys,
        { [user]: { EDGE: { ['curve25519:' + id]: id } } },
      );
    }
    await edge.stop();
    const disk = await openStore({
      dir: `${tls.dir}/facade-store`,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { tenant: tenantSchema, server: serverSchema } });
    try {
      const conn = await disk.tenant(server);
      assertEquals(
        await conn.query(
          'SELECT key_id,key_json FROM one_time_keys WHERE device_id=?',
          ['HOME'],
        ),
        [],
      );
      assertEquals(
        await conn.query(
          'SELECT key_id,material_hash FROM key_consumptions WHERE device_id=?',
          ['HOME'],
        ),
        [],
      );
      assertEquals(
        await conn.query(
          'SELECT key_id,key_json FROM fallback_keys WHERE device_id=?',
          ['HOME'],
        ),
        [],
      );
      const notes = await conn.query(
        'SELECT payload FROM fallback_use_intents',
      );
      assertEquals(notes.length, 1);
      assertEquals(JSON.parse(String(notes[0].payload)).id, 'home-spare');
    } finally {
      await disk.close();
    }
    edge = await facadeProcess(
      file('facade'),
      'facade: link/local admin ready',
    );
    await fixtureLink(file('home'), await edge.port('link'));
    edgePort = await edge.port('client');
    assertEquals(await post(edgePort, 'keys/claim', req, token), expected);

    home = await facadeProcess(file('home'), 'federation: enabled');
    const restarted = await home.port('client');
    const edgeIdentity =
      (await adminCall(socket('facade'), 'facade/status')).body.result;
    await home.observations.fact({
      peer: node,
      source: node,
      incarnation: edgeIdentity.incarnation,
      stream: `device-fallback:${user}`,
    }, (record) => JSON.stringify(record.payload).includes('"kind":"used"'));
    const after = await client(
      restarted,
      'sync?timeout=0&since=' + encodeURIComponent(before.body.next_batch),
      undefined,
      homeToken,
    );
    assertEquals(after.status, 200);
    assertEquals(after.body.device_unused_fallback_key_types, []);
    const slideAfter = await slide(restarted, slideBefore.body.pos);
    assertEquals(slideAfter.status, 200);
    assertEquals(
      slideAfter.body.extensions.e2ee.device_unused_fallback_key_types,
      [],
    );
    const [atHome, atEdge, atPeer] = await Promise.all([
      post(restarted, 'keys/claim', req, homeToken),
      post(edgePort, 'keys/claim', req, token),
      federationClaim(req.one_time_keys),
    ]);
    assertEquals(atHome.body.one_time_keys, {
      [user]: { HOME: { [nextOnceId]: once } },
    });
    assertEquals(atEdge, expected);
    assertEquals(atPeer, peerResult);

    const accountPath = `user/${user}/account_data/org.communico.restore`;
    const putAccount = (port: number, value: string) =>
      client(port, accountPath, { value }, token, 'v3', 'PUT');
    const domainScope = {
      peer: node,
      source: node,
      incarnation: edgeIdentity.incarnation,
      stream: `domain:${user}`,
    };
    const domainValue = (value: string) => (record: LinkRecord) => {
      const { operation } = (record.payload as {
        body: { operation?: { kind: string; payload: string } };
      }).body;
      return operation?.kind === 'account-data' &&
        JSON.parse(operation.payload).value === value;
    };
    // Take an archive with the old spare and an accepted offline mutation.
    // Advance both directions on the live link, then roll just the facade back.
    await home.stop();
    assertEquals((await putAccount(edgePort, 'archived')).status, 200);
    await edge.stop();
    const configPath = file('facade');
    const defaultsPath = 'defaults/communico.toml';
    const settings = {
      ...loadConfig({ defaultsPath, configPath, env: {} }),
      configPath,
      defaultsPath,
    };
    const archive = `${tls.dir}/archive`;
    const source = await openStore(settings.config.store, {
      schemas: { tenant: tenantSchema, server: serverSchema, room: roomSchema },
    });
    try {
      await createBackup(source, archive, settings);
    } finally {
      await source.close();
    }
    edge = await facadeProcess(configPath, 'facade: link/local admin ready');
    await fixtureLink(file('home'), await edge.port('link'));
    home = await facadeProcess(file('home'), 'federation: enabled');
    const liveHome = await home.port('client');
    await home.observations.fact(domainScope, domainValue('archived'));
    assertEquals(
      (await putAccount(await edge.port('client'), 'after-cut')).status,
      200,
    );
    const oldAuthor = await home.observations.fact(
      domainScope,
      domainValue('after-cut'),
    );
    const roomNamePath = `rooms/${room.body.room_id}/state/m.room.name`;
    const profilePath = `profile/${user}/displayname`;
    assertEquals(
      (await client(
        liveHome,
        roomNamePath,
        { name: 'After archive' },
        homeToken,
        'v3',
        'PUT',
      )).status,
      200,
    );
    assertEquals(
      (await client(
        liveHome,
        profilePath,
        { displayname: 'After archive' },
        homeToken,
        'v3',
        'PUT',
      )).status,
      200,
    );
    const replacementId = 'signed_curve25519:replacement';
    const replacement = { key: publicKey(), fallback: true };
    await signJson(replacement, user, signing, pair.privateKey);
    assertEquals(
      (await post(liveHome, 'keys/upload', {
        fallback_keys: { [replacementId]: replacement },
      }, homeToken)).status,
      200,
    );
    const replacementApplied = await edge.observations.fact(
      spareScope,
      homeSpare('replacement'),
    );
    const current = {
      status: 200,
      body: {
        failures: {},
        one_time_keys: { [user]: { HOME: { [replacementId]: replacement } } },
      },
    };
    assertEquals(
      await post(await edge.port('client'), 'keys/claim', req, token),
      current,
    );
    const homeSettings = loadConfig({
      defaultsPath,
      configPath: file('home'),
      env: {},
    });
    const schemas = {
      tenant: tenantSchema,
      server: serverSchema,
      room: roomSchema,
    };
    await home.observations.wait(
      (event) =>
        event.kind === 'fallback-ack' && event.peer === node &&
        event.stream.incarnation === spareScope.incarnation &&
        event.stream.stream === spareScope.stream &&
        event.applied.sequence === replacementApplied.sequence &&
        event.applied.hash === replacementApplied.hash,
      0,
      undefined,
      AbortSignal.timeout(10_000),
    );
    await home.stop();
    await edge.stop();
    const restored = await restoreBackup(archive, {}, {
      ...settings,
      config: {
        ...settings.config,
        store: { ...settings.config.store, dir: `${tls.dir}/restored` },
        media: { ...settings.config.media, root: `${tls.dir}/restored-media` },
      },
    });
    edge = await facadeProcess(
      restored.configPath,
      'facade: link/local admin ready',
    );
    edgePort = await edge.port('client');
    const unavailable = await post(edgePort, 'keys/claim', req, token);
    assertEquals(unavailable.status, 200);
    assertEquals(
      unavailable.body.one_time_keys,
      {},
      'restored spare must not be served',
    );
    assertEquals(unavailable.body.failures[server].errcode, 'M_UNAVAILABLE');
    assertEquals((await federationClaim(req.one_time_keys)).status, 503);
    assertEquals((await putAccount(edgePort, 'restored-offline')).status, 200);
    // Restart must preserve the fresh incarnation and not re-confirm the spare.
    await edge.stop();
    const restoredDisk = await openStore(
      { ...settings.config.store, dir: `${tls.dir}/restored` },
      { schemas },
    );
    let offlineFact;
    try {
      const [fact] = await (await restoredDisk.tenant(server)).query(
        'SELECT incarnation,operation_id FROM domain_operations WHERE kind=? AND payload_json=?',
        ['account-data', JSON.stringify({ value: 'restored-offline' })],
      );
      assertEquals(typeof fact?.operation_id, 'string');
      offlineFact = fact;
      assertEquals(
        fact.incarnation === oldAuthor.incarnation,
        false,
        'a restored facade must not reuse its old author incarnation offline',
      );
    } finally {
      await restoredDisk.close();
    }
    edge = await facadeProcess(
      restored.configPath,
      'facade: link/local admin ready',
    );
    assertEquals(
      await post(await edge.port('client'), 'keys/claim', req, token),
      unavailable,
    );
    await fixtureLink(file('home'), await edge.port('link'));
    home = await facadeProcess(file('home'), 'federation: enabled');
    const restoredHome = home, restoredEdge = edge;
    const homeApplied = (stream: string) => (event: FacadeObservation) =>
      event.kind === 'applied' && event.peer === 'home' &&
      event.record.source === 'home' && event.record.stream === stream &&
      event.record.incarnation !== spareScope.incarnation;
    await t.step(
      'restored offline account data is observed at home',
      async () => {
        await restoredHome.observations.wait(
          (event) =>
            event.kind === 'applied' && event.peer === node &&
            event.record.stream === domainScope.stream &&
            domainValue('restored-offline')(event.record),
          0,
          (scope) => scope.peer === node && scope.stream === domainScope.stream,
          AbortSignal.timeout(15_000),
        );
      },
    );
    await t.step(
      'current home-owned scopes are applied in the new generation',
      async () => {
        const signal = AbortSignal.timeout(15_000);
        // The directory cut also depends on the empty membership baseline.
        const scopes = await Promise.allSettled(
          [...homeScopes, `to-device:${user}`].map(async (stream) => {
            await restoredEdge.observations.wait(
              (event) =>
                homeApplied(stream)(event) &&
                (!stream.startsWith('domain:') || (event.kind === 'applied' &&
                  (event.record.payload as { body: { kind: string } }).body
                      .kind ===
                    'domain-bootstrap')),
              0,
              (scope) =>
                scope.peer === 'home' && scope.stream === stream &&
                scope.incarnation !== spareScope.incarnation,
              signal,
            ).catch((cause) => {
              throw new Error(`no current ${stream} application`, { cause });
            });
          }),
        );
        const missing = scopes.flatMap((scope) =>
          scope.status === 'rejected' ? [scope.reason] : []
        );
        if (missing.length) {
          throw new AggregateError(
            missing,
            'current home-owned scopes missing',
          );
        }
        const port = await restoredEdge.port('client');
        assertEquals(await client(port, profilePath, undefined, token), {
          status: 200,
          body: { displayname: 'After archive' },
        });
        assertEquals(await client(port, roomNamePath, undefined, token), {
          status: 200,
          body: { name: 'After archive' },
        });
      },
    );
    await t.step(
      'replacement spare key is observed and claimable',
      async () => {
        await restoredEdge.observations.wait(
          (event) =>
            event.kind === 'applied' && homeApplied(spareScope.stream)(event) &&
            homeSpare('replacement')(event.record),
          0,
          (scope) =>
            scope.peer === 'home' && scope.stream === spareScope.stream &&
            scope.incarnation !== spareScope.incarnation,
          AbortSignal.timeout(15_000),
        );
        assertEquals(
          await post(
            await restoredEdge.port('client'),
            'keys/claim',
            req,
            token,
          ),
          current,
        );
      },
    );
    await home.stop();
    await t.step(
      'archived account work reconciles without repeating home effects',
      async () => {
        const homeDisk = await openStore(homeSettings.config.store, {
          schemas,
        });
        try {
          const facts = await (await homeDisk.tenant(server)).query(
            'SELECT incarnation,operation_id,payload_json FROM domain_operations WHERE kind=? AND source=? ORDER BY payload_json',
            ['account-data', node],
          );
          assertEquals(
            facts.map((row) => JSON.parse(String(row.payload_json)).value),
            ['after-cut', 'archived', 'restored-offline'],
          );
          assertEquals(facts[0]?.incarnation, oldAuthor.incarnation);
          assertEquals(facts[1]?.incarnation, oldAuthor.incarnation);
          assertEquals(facts[2]?.incarnation, offlineFact.incarnation);
          assertEquals(facts[2]?.operation_id, offlineFact.operation_id);
        } finally {
          await homeDisk.close();
        }
      },
    );
  } finally {
    await edge?.stop();
    await home?.stop();
    await remote?.close();
  }
});
