import { assert, assertEquals, assertMatch, assertThrows } from '@std/assert';
import WebSocket from 'ws';
import type { AdminEventTopic } from '#engine/admin/events.ts';
import { setConfigForTests } from '#engine/config.ts';
import { registerFacadeWorker } from '#engine/facade/fleet.ts';
import { startHomeLinks } from '#engine/facade/home.ts';
import { certificatePin, initializeNode } from '#engine/facade/identity.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { LINK_CAPABILITIES } from '#engine/facade/protocol.ts';
import { recordPending } from '#engine/federation/peers.ts';
import { createRoom } from '#engine/room/create.ts';
import { enqueueRoomDelivery } from '#engine/server/delivery.ts';
import { storeReport } from '#engine/server/reports.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/index.ts';
import { startAdmin } from '#root/api/admin/index.ts';
import { startAdminHttp } from '#root/api/admin-http/listener.ts';
import { ServerLifetime } from '#root/api/server-lifetime.ts';
import { bounded } from '#tests/helpers/server-process.ts';
import { startHttp } from '#tests/http-app.ts';
import { adminCall } from '#tests/admin-client.ts';
import { facadeTls } from '#tests/support/facade-tls.ts';

const SERVER = 'admin.example';
const OPERATOR = `@operator:${SERVER}`;
const PASSWORD = 'test-password';
const CERT = 'tests/fixtures/tls/localhost.crt';

Deno.test('admin HTTP mounts only on an enabled home listener and owns WebSockets on drain', async () => {
  const http = await startHttp();
  const lifetime = new ServerLifetime();
  let listener: ReturnType<typeof startAdminHttp> = null;
  let socket: WebSocket | undefined;
  try {
    setConfigForTests({ admin: { http: { bind: '' } } });
    assertEquals(
      startAdminHttp(http.app, lifetime, { version: 'test-version' }),
      null,
    );
    setConfigForTests({
      server: { role: 'facade' },
      admin: { http: { bind: '127.0.0.1', port: 0 } },
    });
    assertThrows(
      () => startAdminHttp(http.app, lifetime, { version: 'test-version' }),
      Error,
      'only supported on home nodes',
    );
    setConfigForTests({
      admin: {
        users: [`@operator:${http.app.tenant.serverName}`],
        http: { bind: '127.0.0.1', port: 0 },
      },
    });
    await http.registerTestUser('operator', PASSWORD);
    listener = startAdminHttp(http.app, lifetime, { version: 'test-version' });
    assert(listener);
    const port = listener.server.addr.port;
    const matrix = await http.matrix(
      new Request('http://localhost/api/v1/discovery'),
    );
    assertEquals(matrix.status, 404);
    await matrix.body?.cancel();
    const base = `http://127.0.0.1:${port}`;
    const sid = await login(base, 'cookie');
    const discovery = await fetch(base + '/api/v1/discovery', {
      headers: { Origin: base },
    });
    assertEquals((await discovery.json()).originAllowed, true);
    const status = await fetch(base + '/api/v1/status', {
      headers: { Cookie: sid.cookie },
    });
    const state = (await status.json()).status;
    assertEquals(state.server, http.app.tenant.serverName);
    assertEquals(state.version, 'test-version');
    assertEquals(state.role, 'home');
    assertEquals(state.adminHttp, { bind: '127.0.0.1', port });
    assert(typeof state.uptimeSeconds === 'number');
    assert(!Object.hasOwn(state, 'store'));

    const hello = Promise.withResolvers<unknown>();
    const closed = Promise.withResolvers<number>();
    socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events`, {
      headers: { Origin: base, Cookie: sid.cookie },
    });
    socket.once(
      'message',
      (frame) => hello.resolve(JSON.parse(frame.toString())),
    );
    socket.once('close', (code) => closed.resolve(code));
    socket.on('error', hello.reject);
    assertEquals(await bounded(hello.promise), {
      type: 'hello',
      heartbeatMs: 25_000,
      bootId: listener.events.bootId,
    });
    assertEquals(await lifetime.drain(1), {});
    const unavailable = await fetch(base + '/api/v1/discovery');
    assertEquals(unavailable.status, 503);
    assertEquals(unavailable.headers.get('Cache-Control'), 'private, no-store');
    assertEquals(await unavailable.json(), {
      code: 'unavailable',
      message: 'Server draining',
    });
    await lifetime.close();
    await listener.close();
    assertEquals(await bounded(closed.promise), 1001);
  } finally {
    socket?.terminate();
    await listener?.close();
    setConfigForTests({});
    await http.close();
  }
});

Deno.test('admin HTTP operator routes reuse durable rooms, reports, federation and facade owners', async (t) => {
  setConfigForTests({
    server: { name: SERVER },
    admin: { users: [OPERATOR], http: { bind: '127.0.0.1', port: 0 } },
    facade: { linkcert: CERT, acme: 'staging' },
  });
  const http = await startHttp();
  const { app } = http;
  const lifetime = new ServerLifetime();
  let listener: ReturnType<typeof startAdminHttp> = null;
  try {
    await http.registerTestUser('operator', PASSWORD);
    let generation = 1;
    listener = startAdminHttp(app, lifetime, {
      version: 'test-version',
      tls: {
        tlsStatus: () =>
          Promise.resolve({ pairing: { id: 'example', state: 'paired' } }),
        rotateTls: () =>
          Promise.resolve({ generation: ++generation, spkiSha256: 'test-pin' }),
      },
    });
    assert(listener);
    const topics: AdminEventTopic[] = [];
    listener.events.subscribe((event) => {
      if (event.type === 'changed') topics.push(event.topic);
    });
    const base = `http://127.0.0.1:${listener.server.addr.port}`;
    const { token } = await login(base, 'bearer');
    assertMatch(token, /^[A-Za-z0-9_-]{43}$/);
    const call = async function call(
      path: string,
      method = 'GET',
      body?: unknown,
      status = 200,
    ) {
      const response = await fetch(`${base}/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const result = await response.json();
      assertEquals(
        response.status,
        status,
        `${method} ${path}: ${JSON.stringify(result)}`,
      );
      return result;
    };
    await t.step(
      'rooms: filter, encoded drop, missing path validation and purge',
      async () => {
        const room = await createRoom(
          app.store,
          { creator: OPERATOR },
          app.tenant.signer(),
        );
        assertEquals(
          (await call('/rooms?purgeable=false')).rooms.map((
            r: { room_id: string },
          ) => r.room_id),
          [room.roomId],
        );
        assertEquals(await call('/rooms?purgeable=true'), { rooms: [] });
        assertEquals(
          (await call('/rooms?purgeable=yes', 'GET', undefined, 400)).code,
          'invalid_query',
        );
        assertEquals(
          (await call('/rooms/%FF/drop', 'POST', undefined, 400)).code,
          'invalid_path',
        );
        assertEquals(
          (await call(`/rooms/${encodeURIComponent(room.roomId)}/drop`, 'POST'))
            .result.room_id,
          room.roomId,
        );
        assertEquals(await call('/rooms'), { rooms: [] });
        assertEquals(
          await call('/rooms/purge', 'POST', { olderThanMs: null }),
          { result: [] },
        );
        assertEquals(topics.splice(0), ['rooms', 'rooms']);
      },
    );
    await t.step(
      'reports: cursor, validation, resolution and persisted status',
      async () => {
        for (const reason of ['one', 'two']) {
          await storeReport(app.server, {
            kind: 'user',
            reporter: OPERATOR,
            userId: `@reported:${SERVER}`,
            reason,
          });
        }
        const page = await call('/reports?kind=user&status=open&limit=1');
        assertEquals(page.reports.map((r: { reason: string }) => r.reason), [
          'one',
        ]);
        assertEquals(page.nextAfter, page.reports[0].id);
        const tail = await call(`/reports?after=${page.nextAfter}`);
        assertEquals(tail.reports.map((r: { reason: string }) => r.reason), [
          'two',
        ]);
        assertEquals(tail.nextAfter, null);
        assertEquals(
          (await call('/reports?after=NaN', 'GET', undefined, 400)).code,
          'M_INVALID_PARAM',
        );
        const resolved = await call(
          `/reports/${page.nextAfter}/resolve`,
          'POST',
          { resolution: 'reviewed' },
        );
        assertEquals(resolved.report.resolution, 'reviewed');
        const resolvedWithoutNote = await call(
          `/reports/${tail.reports[0].id}/resolve`,
          'POST',
          {},
        );
        assert(typeof resolvedWithoutNote.report.resolvedMs === 'number');
        assertEquals(resolvedWithoutNote.report.resolution, null);
        assertEquals(
          (await call('/reports?status=resolved')).reports.length,
          2,
        );
        assertEquals(topics.splice(0), ['reports', 'reports']);
      },
    );
    await t.step(
      'federation: blocks, peers, pending decisions, keys and durable outbox',
      async () => {
        const pattern = '*.blocked.example';
        const encodedPattern = pattern.replace('*', '%2A');
        const added = await call('/federation/blocks', 'POST', {
          pattern,
          note: 'test',
        }, 201);
        assertEquals(added.block.pattern, pattern);
        assertEquals(await call('/federation/blocks'), {
          blocks: [added.block],
        });
        assertEquals(
          await call(`/federation/blocks/${encodedPattern}`, 'DELETE'),
          { result: true },
        );
        assertEquals(await call('/federation/blocks'), { blocks: [] });

        const name = 'peer.example:8448';
        const encodedName = encodeURIComponent(name);
        const peer = await call('/federation/peers', 'POST', {
          name,
          trust: 'ca',
          note: 'approved',
        }, 201);
        assertEquals(peer.peer.name, name);
        assertEquals(await call('/federation/peers'), { peers: [peer.peer] });
        assertEquals(await call(`/federation/peers/${encodedName}`, 'DELETE'), {
          result: true,
        });
        assertEquals(await call('/federation/peers'), { peers: [] });

        await recordPending(app.server, name, 'inbound', true, 'test');
        await recordPending(
          app.server,
          'reject.example',
          'inbound',
          false,
          'test',
        );
        assertEquals((await call('/federation/pending')).pending.length, 2);
        assertEquals(
          await call(`/federation/pending/${encodedName}/approve`, 'POST', {
            host: 'peer.example',
            port: 8448,
          }),
          { result: null },
        );
        assertEquals(
          await call('/federation/pending/reject.example/reject', 'POST', {
            block: true,
          }),
          { result: null },
        );
        assertEquals(
          (await call('/federation/peers')).peers[0].host,
          'peer.example',
        );
        assertEquals(
          (await call('/federation/blocks')).blocks[0].pattern,
          'reject.example',
        );
        assertEquals(await call('/federation/pending'), { pending: [] });

        assertEquals(await call(`/federation/keys?name=${encodedName}`), {
          servers: [{ rows: [], doc: null }],
          changes: [],
        });
        assertEquals(
          await call(`/federation/keys/${encodedName}/accept`, 'POST'),
          { result: false },
        );
        assertEquals(
          await call(`/federation/keys/${encodedName}/forget`, 'POST'),
          { result: null },
        );
        await enqueueRoomDelivery(app.server, `!room:${SERVER}`, 1, '$event', [
          name,
          'other.example',
        ], 7);
        const before = await call(
          `/federation/outbox?destination=${encodedName}`,
        );
        assertEquals(
          before.outbox.rows.map((
            row: { destination: string; addedMs: number },
          ) => [row.destination, row.addedMs]),
          [[name, 7]],
        );
        assertEquals(
          await call(`/federation/outbox/${encodedName}/retry`, 'POST'),
          { result: null },
        );
        const after = await call(
          `/federation/outbox?destination=${encodedName}`,
        );
        assert(after.outbox.rows[0].addedMs > 7);
        assertEquals(
          await call(`/federation/outbox/${encodedName}/prune`, 'POST'),
          { result: 1 },
        );
        assertEquals(
          (await call('/federation/outbox')).outbox.rows[0].destination,
          'other.example',
        );
        assertEquals(topics.splice(0), Array(10).fill('federation'));
      },
    );
    await t.step(
      'facade: pairing revoke, scoped replication, conflicts and home TLS operations',
      async () => {
        const pin = certificatePin(await Deno.readTextFile(CERT));
        const pairs = new Pairings(
          app.server,
          app.tenant.signer(),
          app.tenant.publicB64,
          pin,
        );
        const pairing = await pairs.create({
          node: 'edge_a',
          url: 'https://edge.example:9443',
          facadePin: pin,
          expires: Date.now() + 60_000,
          required: [],
        });
        assertEquals((await call('/facade/status')).facade[0].state, 'pending');
        assertEquals(
          await call('/facade/replication?scopes=room%3Aabsent,room%3Aother'),
          {
            replication: { sources: [], streams: [] },
          },
        );
        const conflicts =
          (await call('/facade/conflicts?kind=profile&localpart=operator'))
            .conflicts;
        assert(Array.isArray(conflicts.alternatives));
        const missing = await call('/facade/revoke', 'POST', {
          pairing: 'missing',
        }, 401);
        assertEquals(missing, {
          code: 'LINK_ENROLLMENT_REFUSED',
          message: 'unknown pairing',
        });
        assertEquals(
          (await call('/facade/revoke', 'POST', { pairing: pairing.id })).result
            .id,
          pairing.id,
        );
        assertEquals((await call('/facade/status')).facade[0].state, 'revoked');
        assertEquals((await call('/facade/tls/status')).tls.mode, 'staging');
        assertEquals(await call('/facade/tls/rotate', 'POST'), {
          result: { generation: 2, spkiSha256: 'test-pin' },
        });
        assertEquals(topics.splice(0), ['facade', 'facade']);
      },
    );
    await t.step(
      'untrusted requests and host-path operations are denied before dispatch',
      async () => {
        const unauthenticated = await fetch(base + '/api/v1/federation/blocks');
        assertEquals(unauthenticated.status, 401);
        assertEquals((await unauthenticated.json()).code, 'unauthenticated');
        assertEquals(
          (await call('/rooms/purge', 'POST', {
            olderThanMs: 1,
            roomId: 'unknown',
          }, 400)).code,
          'invalid_body',
        );
        for (
          const path of [
            '/backup',
            '/federation-cert/write',
            '/facade/begin',
            '/facade/initialize',
            '/facade/accept',
            '/facade/replace',
            '/facade/conflicts/export',
            '/facade/tls/resume',
          ]
        ) {
          assertEquals(
            (await call(path, 'POST', { path: '/host-only' }, 404)).code,
            'not_found',
          );
        }
        const pairHostPath = await call(
          '/facade/pair',
          'POST',
          { facadeCode: 'communico-facade-v1:x', path: '/host-only' },
          400,
        );
        assertEquals(pairHostPath.code, 'invalid_body');
        assertEquals(pairHostPath.message, 'Unknown field in JSON body');
        assertEquals(topics, []);
      },
    );
  } finally {
    await listener?.close();
    setConfigForTests({});
    await http.close();
  }
});

Deno.test('Home fleet HTTP and socket use current bindings, including TLS rotation after first slot retirement', async () => {
  const tls = await facadeTls();
  const node = 'edge_b';
  const socket = `${tls.dir}/home.sock`;
  setConfigForTests({
    server: { name: SERVER },
    admin: { users: [OPERATOR], http: { bind: '127.0.0.1', port: 0 } },
    store: { dir: tls.dir },
    federation: { enabled: false, timeoutms: 12345 },
    facade: {
      nodes: ['edge_a', node],
      linkcert: `${tls.dir}/home.crt`,
      linkkey: `${tls.dir}/home.key`,
      linkcacerts: [`${tls.dir}/ca.crt`],
      acme: 'staging',
      pollseconds: 3600,
    },
  });
  const http = await startHttp();
  const { app } = http;
  let links: Awaited<ReturnType<typeof startHomeLinks>> | undefined;
  let listener: ReturnType<typeof startAdminHttp> = null;
  let unix: Awaited<ReturnType<typeof startAdmin>> | undefined;
  try {
    await http.registerTestUser('operator', PASSWORD);
    // Start before enrolling so neither slot has a live worker. The CA is
    // restricted to loopback even if the test unexpectedly tries to issue.
    links = await startHomeLinks(app, undefined, undefined, undefined, {
      directory: 'https://127.0.0.1:1/directory',
      apiRoots: tls.home.ca,
    });
    listener = startAdminHttp(app, new ServerLifetime(), {
      version: 'test',
      tls: links,
    });
    assert(listener);
    unix = await startAdmin(app, socket, undefined, links);
    const base = `http://127.0.0.1:${listener.server.addr.port}`;
    const { token } = await login(base, 'bearer');
    const read = async function read(path: string, method = 'GET') {
      const response = await fetch(`${base}/api/v1/facade/${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
        body: method === 'POST' ? '{}' : undefined,
      });
      const result = await response.json();
      assertEquals(response.status, 200, JSON.stringify(result));
      return result;
    };
    assertEquals((await read('status')).facade, []);
    const pairs = new Pairings(
      app.server,
      app.tenant.signer(),
      app.tenant.publicB64,
      tls.homePin,
    );
    const create = (name: string) =>
      pairs.create({
        node: name,
        url: 'https://127.0.0.1:1',
        facadePin: tls.facadePin,
        expires: Date.now() + 60_000,
        required: [...LINK_CAPABILITIES],
      });
    const enroll = async function enroll() {
      const bundle = await create(node);
      const store = await openStore({
        dir: `${tls.dir}/${bundle.id}`,
        library: './.native/libturso_ffi.so',
        checkpointlogbytes: 65536,
        maxopenfiles: 8,
        idleseconds: 300,
      }, { schemas: { server: serverSchema, tenant: tenantSchema } });
      try {
        const db = await store.server();
        const identity = await initializeNode(db, SERVER, node);
        const edge = new Pairings(
          db,
          identity.signer(),
          identity.publicKey,
          tls.facadePin,
          identity,
        );
        await edge.accept(bundle);
        const grant = await pairs.grant(
          bundle.id,
          await edge.challenge(bundle.id, bundle.secret, tls.homePin),
        );
        const granting = (await read('status')).facade.find(
          (row: { id: string }) => row.id === bundle.id,
        );
        assertEquals(granting.state, 'granting');
        assertEquals(typeof granting.restartRequired, 'boolean');
        assert(!('link' in granting));
        await pairs.confirm(
          bundle.id,
          await edge.complete(bundle.id, grant, tls.homePin),
        );
        return { node, pairing: bundle.id, incarnation: identity.incarnation };
      } finally {
        await store.close();
      }
    };
    const first = await create('edge_a');
    const pending = (await read('status')).facade[0];
    assertEquals(pending.state, 'pending');
    assertEquals(typeof pending.restartRequired, 'boolean');
    await pairs.revoke(first.id, 100);
    const second = await enroll();
    const current = (rows: { state: string }[]) =>
      rows.findIndex((row) => row.state === 'paired');
    const rows = (await read('status')).facade;
    const active = rows[current(rows)];
    assertEquals(active.id, second.pairing);
    assertEquals(active.incarnation, second.incarnation);
    assertEquals(active.pending, { outbound: null, inbound: null });
    assertEquals(active.link.state, 'unknown');
    assertEquals(active.freshForMs, 3600000 + 12345);
    assertEquals(active.roamingDuplicateTransactions, 0);
    const worker = registerFacadeWorker(app.server, second);
    worker.observe(true, {
      revision: active.revision,
      incoming: [],
      outgoing: [],
      scopes: [],
      exportAcks: [],
      observation: { version: '1.0' },
    });
    const fleet = (await read('status')).facade;
    const socketFleet = (await adminCall(socket, 'facade/status')).body.result;
    const row = fleet[current(fleet)];
    assertEquals(row.link.state, 'connected');
    assertEquals(row.version, '1.0');
    assertEquals(socketFleet[current(socketFleet)].link, row.link);
    assertEquals(socketFleet[current(socketFleet)].pending, row.pending);
    assert(!JSON.stringify(fleet).includes(tls.facadePin));
    const status = (await read('tls/status')).tls;
    assertEquals(status.node, node);
    assertEquals(status.pairing.id, second.pairing);
    assertEquals(status.nodes[0].pairing.state, 'revoked');
    assertEquals(status.nodes[1].pairing.id, second.pairing);
    assertEquals(status.schedule, null);
    const intent = (await read('tls/rotate', 'POST')).result;
    assertEquals(intent.generation, 1);
    const rotated = (await adminCall(socket, 'facade/tls/status')).body.result;
    assertEquals(rotated.pending, intent);
    assertEquals(rotated.nodes[1].inventory.pending, intent);
    assertEquals(rotated.nodes[0].inventory, undefined);
    await pairs.revoke(second.pairing, 200);
    const replacement = await enroll();
    const after = (await read('status')).facade;
    const fresh = after[current(after)];
    assertEquals(fresh.id, replacement.pairing);
    assert(fresh.incarnation !== second.incarnation);
    assertEquals(fresh.link.lastContact, null);
    assertEquals(fresh.version, null);
    const old = after.find((entry: { id: string }) =>
      entry.id === second.pairing
    );
    assertEquals(old.retiredAt, 200);
    for (const field of ['link', 'pending', 'version', 'disk', 'peers']) {
      assert(!(field in old));
    }
    worker.close();
  } finally {
    await unix?.shutdown();
    await listener?.close();
    await links?.close();
    await http.close();
    await tls.close();
    setConfigForTests({});
  }
});

async function login(base: string, use: 'cookie' | 'bearer') {
  const response = await fetch(base + '/api/v1/session', {
    method: 'POST',
    headers: { Origin: base },
    body: JSON.stringify({ username: 'operator', password: PASSWORD, use }),
  });
  const body = await response.json();
  assertEquals(response.status, 201, JSON.stringify(body));
  return {
    token: body.token,
    cookie: response.headers.get('Set-Cookie')?.split(';')[0] ?? '',
  };
}
