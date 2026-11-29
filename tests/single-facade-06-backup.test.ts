import { assert, assertEquals } from '@std/assert';
import Olm from '@matrix-org/olm';
import { adminCall } from './admin-client.ts';
import { facadeProcess } from './helpers/facade-process.ts';
import { fixtureLink } from './helpers/fixture-listeners.ts';
import { facadeTls } from './support/facade-tls.ts';

Deno.test('06-backup: the facade accepts and restores a session with home stopped', async () => {
  await Olm.init();
  const recovery = new Olm.PkDecryption();
  const encryption = new Olm.PkEncryption();
  const replacement = new Olm.PkDecryption();
  const restoredGroup = new Olm.InboundGroupSession();
  const public_key = recovery.generate_key();
  encryption.set_recipient_key(public_key);
  const content = JSON.stringify({
    type: 'm.room.message',
    content: { body: 'restored from an offline backup' },
  });
  const exported = new Olm.InboundGroupSession();
  // A sender's first ratchet key precedes the first encrypted event.
  const roomKey = new Olm.OutboundGroupSession();
  roomKey.create();
  exported.create(roomKey.session_key());
  const roomCiphertext = roomKey.encrypt(content);
  const room = '!backup:logical.test';
  const roomPath = encodeURIComponent(room);
  const tls = await facadeTls();
  const file = (side: string) => `${tls.dir}/${side}.toml`;
  const socket = (side: string) => `${tls.dir}/${side}.sock`;
  const bundlefile = `${tls.dir}/bundle.json`;
  const server = 'logical.test';
  const node = 'edge_a';
  const user = `@owner:${server}`;
  const metadata = {
    algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
    auth_data: { public_key },
  };
  const key = {
    is_verified: true,
    first_message_index: 0,
    forwarded_count: 0,
    session_data: encryption.encrypt(
      JSON.stringify({ session_key: exported.export_session(0) }),
    ),
  };
  // Home initially allows entries larger than the facade's upload limit.
  const homeKey = {
    ...key,
    session_data: { ...key.session_data, extension: 'x'.repeat(2048) },
  };
  const credentials = { username: 'owner', password: 'backup-password' };
  async function request(
    port: number,
    path: string,
    method = 'GET',
    body?: unknown,
    token?: string,
  ) {
    const response = await fetch(
      `http://127.0.0.1:${port}/_matrix/client/v3/${path}`,
      {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );
    return { status: response.status, body: await response.json() };
  }
  let home: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  let edge: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  let failure: { error: unknown } | undefined;
  let cleanup: AggregateError | undefined;
  try {
    for (const side of ['home', 'facade']) {
      await Deno.writeTextFile(
        file(side),
        `[server]\nname="${server}"\nrole="${side}"\nport=0\n` +
          `[store]\ndir="${tls.dir}/${side}-store"\n` +
          `[admin]\nsocket="${socket(side)}"\n` +
          `[e2ee]\nmaxbackupsessions=2\nmaxbackupbytes=${
            side === 'home' ? 8192 : 1024
          }\n` +
          `maxkeybytes=${side === 'home' ? 65536 : 2048}\n` +
          `[media]\nroot="${tls.dir}/${side}-media"\n` +
          `[federation]\nenabled=true\nport=0\ncert="${tls.dir}/${side}.crt"\nkey="${tls.dir}/${side}.key"\n` +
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
    const registration = await request(
      homePort,
      'register',
      'POST',
      credentials,
    );
    assertEquals(registration.status, 401);
    const enrolled = await request(homePort, 'register', 'POST', {
      ...credentials,
      auth: { type: 'm.login.dummy', session: registration.body.session },
    });
    assertEquals(enrolled.status, 200);
    const created = await request(
      homePort,
      'room_keys/version',
      'POST',
      metadata,
      enrolled.body.access_token,
    );
    assertEquals(created.status, 200);
    const version = created.body.version;
    assertEquals(
      (await request(
        homePort,
        `room_keys/keys/${roomPath}/home-session?version=${version}`,
        'PUT',
        homeKey,
        enrolled.body.access_token,
      )).status,
      200,
    );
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
    for (const stream of ['auth', 'key-bootstrap', 'devices', 'domain']) {
      await edge.observations.fact(
        {
          peer: 'home',
          source: 'home',
          incarnation: paired.body.result.id,
          stream: `${stream}:${user}`,
        },
        (record) =>
          stream !== 'domain' ||
          JSON.stringify(record.payload).includes(public_key),
      );
    }
    await edge.observations.fact(
      {
        peer: 'home',
        source: 'home',
        incarnation: paired.body.result.id,
        stream: `domain:${user}`,
      },
      (record) =>
        (record.payload as { body?: { kind?: string } }).body?.kind ===
          'domain-bootstrap',
    );
    const edgePort = await edge.port('client');
    const login = await request(edgePort, 'login', 'POST', {
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: credentials.username },
      password: credentials.password,
      device_id: 'offline-backup',
    });
    assertEquals(login.status, 200);
    const token = login.body.access_token;
    const current = await request(
      edgePort,
      'room_keys/version',
      'GET',
      undefined,
      token,
    );
    assertEquals(current.status, 200);
    assertEquals(current.body.version, version);
    await home.stop();
    const path = `room_keys/keys/${roomPath}/${
      encodeURIComponent(roomKey.session_id())
    }?version=${version}`;
    assertEquals(
      (await request(edgePort, path, 'PUT', homeKey, token)).status,
      413,
    );
    assertEquals(
      (await request(edgePort, path, 'PUT', {
        ...key,
        is_verified: 'not a boolean',
      }, token)).status,
      400,
    );
    const upload = await request(edgePort, path, 'PUT', key, token);
    assertEquals(
      upload.status,
      200,
      'facade PUT to held current backup while home is offline',
    );
    assertEquals(upload.body.count, 2);
    assertEquals(await request(edgePort, path, 'GET', undefined, token), {
      status: 200,
      body: key,
    });
    const tie = {
      ...key,
      session_data: encryption.encrypt(
        'equal quality cannot displace a retained key',
      ),
    };
    assertEquals(await request(edgePort, path, 'PUT', tie, token), upload);
    const byRoom = `room_keys/keys/${roomPath}?version=${version}`;
    const all = `room_keys/keys?version=${version}`;
    const second = await request(edgePort, byRoom, 'PUT', {
      sessions: { second: key },
    }, token);
    assertEquals(second.body.count, 3);
    const third = await request(edgePort, all, 'PUT', {
      rooms: { [room]: { sessions: { third: key } } },
    }, token);
    assertEquals(third.body.count, 4);
    assert(
      new Set([
        current.body.etag,
        upload.body.etag,
        second.body.etag,
        third.body.etag,
      ]).size === 4,
    );
    const edgeRestore = await request(edgePort, all, 'GET', undefined, token);
    assert(JSON.stringify(edgeRestore.body).length > 1024);
    assertEquals(
      Object.keys(edgeRestore.body.rooms[room].sessions).sort(),
      [roomKey.session_id(), 'home-session', 'second', 'third'].sort(),
    );
    assertEquals(
      edgeRestore.body.rooms[room].sessions['home-session'],
      homeKey,
    );

    // Reopen the receiving home with a tighter local client upload policy.
    await Deno.writeTextFile(
      file('home'),
      (await Deno.readTextFile(file('home')))
        .replace('maxbackupbytes=8192', 'maxbackupbytes=1024')
        .replace('maxkeybytes=65536', 'maxkeybytes=256'),
    );
    home = await facadeProcess(file('home'), 'federation: enabled');
    const newHomePort = await home.port('client');
    const homeToken = enrolled.body.access_token;
    assertEquals(
      (await request(newHomePort, path, 'PUT', key, homeToken)).status,
      413,
    );
    const deadline = Date.now() + 30_000;
    for (;;) {
      const current = await request(
        newHomePort,
        'room_keys/version',
        'GET',
        undefined,
        homeToken,
      );
      assertEquals(current.status, 200);
      if (current.body.count === 4) {
        assertEquals(current.body.etag, third.body.etag);
        break;
      }
      assert(
        Date.now() < deadline,
        'home did not reconcile the offline backup',
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const replacementPublicKey = replacement.generate_key();
    assertEquals(
      (await request(newHomePort, `room_keys/version/${version}`, 'PUT', {
        ...metadata,
        auth_data: { public_key: replacementPublicKey },
      }, homeToken)).status,
      200,
    );
    const revised = await request(
      newHomePort,
      'room_keys/version',
      'GET',
      undefined,
      homeToken,
    );
    assertEquals(revised.status, 200);
    assertEquals(revised.body.auth_data.public_key, replacementPublicKey);
    assertEquals(revised.body.etag, third.body.etag);
    const homeRestore = await request(
      newHomePort,
      all,
      'GET',
      undefined,
      homeToken,
    );
    assertEquals(homeRestore, edgeRestore);
    const stored =
      homeRestore.body.rooms[room].sessions[roomKey.session_id()].session_data;
    restoredGroup.import_session(
      JSON.parse(
        recovery.decrypt(stored.ephemeral, stored.mac, stored.ciphertext),
      ).session_key,
    );
    assertEquals(restoredGroup.decrypt(roomCiphertext).plaintext, content);
  } catch (error) {
    failure = { error };
  } finally {
    const stops = await Promise.allSettled([
      Promise.resolve().then(() => edge?.stop()),
      Promise.resolve().then(() => home?.stop()),
    ]);
    const resources = await Promise.allSettled([
      Deno.remove(tls.dir, { recursive: true }),
      ...[roomKey, exported, recovery, replacement, encryption, restoredGroup]
        .map((olm) => Promise.resolve().then(() => olm.free())),
    ]);
    const errors = [...stops, ...resources].flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    );
    if (errors.length) {
      cleanup = new AggregateError(
        errors,
        'backup fixture cleanup failed',
      );
    }
  }
  if (failure) {
    if (cleanup) console.error(cleanup);
    throw failure.error;
  }
  if (cleanup) throw cleanup;
});
