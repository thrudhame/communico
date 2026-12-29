import { assert, assertEquals, assertThrows } from '@std/assert';
import { parse } from '@std/toml';
import { listenForSetup } from '#root/api/setup/server.ts';
import {
  decodeFacadePairingCode,
  encodeFacadePairingCode,
} from '#root/api/setup/pairing-code.ts';
import {
  decodeHomeEnrollmentCode,
  encodeHomeEnrollmentCode,
} from '#root/api/setup/pairing-code.ts';
import { certificatePin } from '#engine/facade/identity.ts';
import { ensureLinkCertificate } from '#root/api/setup/cert.ts';
import { pause } from '#tests/helpers/server-process.ts';
import {
  assertSetupPortClosed,
  freeSetupPort,
  postSetup,
  setupApi,
  setupHomeFields,
  setupNode,
} from '#tests/helpers/setup-node.ts';

Deno.test('setup falls back to 8000 only for permission denial on the default port', () => {
  const attempted: number[] = [];
  const listener = {} as Deno.HttpServer<Deno.NetAddr>;
  const signal = new AbortController().signal;
  const result = listenForSetup(
    { hostname: '127.0.0.1', preferredPort: 80, fallbackPort: 8000 },
    signal,
    () => new Response(),
    ({ port }) => {
      attempted.push(port!);
      if (port === 80) throw new Deno.errors.PermissionDenied();
      return listener;
    },
  );
  assertEquals(attempted, [80, 8000]);
  assertEquals(result, listener);
  for (
    const settings of [
      {
        preferredPort: 80,
        fallbackPort: 8000,
        ErrorType: Deno.errors.AddrInUse,
      },
      {
        preferredPort: 8081,
        fallbackPort: null,
        ErrorType: Deno.errors.PermissionDenied,
      },
    ]
  ) {
    attempted.length = 0;
    assertThrows(() =>
      listenForSetup(
        { hostname: '127.0.0.1', ...settings },
        signal,
        () => new Response(),
        ({ port }) => {
          attempted.push(port!);
          throw new settings.ErrorType();
        },
      ), settings.ErrorType);
    assertEquals(attempted, [settings.preferredPort]);
  }
});

Deno.test('setup serves a build hint without a compiled UI bundle', async () => {
  await using home = await setupNode('home', { withoutAssets: true });
  const setup = await home.startSetup();
  assert(home.process.log.includes('deno task build:web'));
  const hint = await fetch(setup);
  assertEquals(hint.status, 503);
  assertEquals(hint.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  const message = await hint.text();
  assert(
    message.includes('deno task build:web') &&
      message.includes('communico.toml'),
  );
  const head = await fetch(setup, { method: 'HEAD' });
  assertEquals(head.status, 503);
  assertEquals(await head.text(), '');
  assertEquals(
    (await fetch(setup + setupApi + 'status').then((r) => r.json()))
      .setupRequired,
    true,
  );
});

Deno.test('setup status respects explicit Admin port and bind defaults', async () => {
  const adminPort = freeSetupPort();
  await using home = await setupNode('home', {
    env: {
      COMMUNICO_ADMIN_HTTP_PORT: String(adminPort),
      COMMUNICO_SETUP_DEFAULT_ADMIN_BIND: '0.0.0.0',
    },
  });
  const setup = await home.startSetup();
  const status = await fetch(setup + setupApi + 'status').then((r) => r.json());
  assertEquals(status.listenPort, Number(new URL(setup).port));
  assertEquals(status.adminPort, adminPort);
  assertEquals(status.adminBind, '0.0.0.0');
});

Deno.test('Home setup only excuses a taken port on the Setup listener address', async () => {
  await using home = await setupNode('home');
  const setup = await home.startSetup();
  const adminPort = Number(new URL(setup).port);
  {
    using disjoint = Deno.listen({ hostname: '127.0.0.2', port: adminPort });
    assertEquals(disjoint.addr.port, adminPort);
    const response = await postSetup(setup, 'home', {
      ...setupHomeFields,
      adminPort,
      adminBind: '127.0.0.2',
    });
    assertEquals(response.status, 400);
    assertEquals(
      (await response.json()).message,
      'Cannot listen on that Admin UI address and port',
    );
    assertThrows(() => Deno.statSync(home.config), Deno.errors.NotFound);
  }
  const reuse = await postSetup(setup, 'home', {
    ...setupHomeFields,
    adminPort,
  });
  assertEquals(reuse.status, 200, await reuse.text());
  await home.process.waitLog(/admin-http: listening/);
  assertEquals(await fetch(setup + setupApi + 'status').then((r) => r.json()), {
    setupRequired: false,
  });
});

Deno.test('an unpublished Home setup can resume only with its already committed admin credentials', async () => {
  await using home = await setupNode('home', { configFailure: 'publication' });
  const setup = await home.startSetup();
  const fields = { ...setupHomeFields, adminPort: freeSetupPort() };
  const failed = await postSetup(setup, 'home', fields);
  assertEquals(failed.status, 500);
  assertEquals(failed.headers.get('Set-Cookie'), null);
  await failed.body?.cancel();
  assertThrows(() => Deno.statSync(home.config), Deno.errors.NotFound);
  const otherPassword = await postSetup(setup, 'home', {
    ...fields,
    password: 'y',
  });
  assertEquals(otherPassword.status, 409);
  assertEquals((await otherPassword.json()).code, 'store_initialized');
  assertThrows(() => Deno.statSync(home.config), Deno.errors.NotFound);
  const resumed = await postSetup(setup, 'home', fields);
  assertEquals(resumed.status, 200, await resumed.text());
  const cookie = resumed.headers.get('Set-Cookie')!.split(';')[0];
  await home.process.waitLog(/admin-http: listening/);
  const session = await fetch(
    `http://127.0.0.1:${fields.adminPort}/api/v1/session`,
    {
      headers: { Cookie: cookie },
    },
  ).then((r) => r.json());
  assertEquals(session.user?.userId, '@mira:haven.example');
});

Deno.test('Facade prepare uses the requested role, reuses the identity for retries, and does not publish config', async () => {
  await using facade = await setupNode('facade');
  const setup = await facade.startSetup();
  const status = await fetch(setup + setupApi + 'status').then((r) => r.json());
  assertEquals(status.defaultRole, 'facade');
  const port = freeSetupPort();
  const fields = {
    serverName: 'haven.example',
    nodeId: 'edge_1',
    url: `https://127.0.0.1:${port}`,
    linkPort: port,
    acme: 'off',
  };
  const first = await postSetup(setup, 'facade/prepare', fields);
  const text = await first.text();
  assertEquals(first.status, 200, text);
  const result = JSON.parse(text);
  const decoded = decodeFacadePairingCode(result.facadeCode);
  assertEquals(decoded.node, fields.nodeId);
  assertEquals(decoded.url, fields.url);
  assertEquals(decoded.facadePin, result.facadePin);
  assertEquals(decoded.acme, fields.acme);
  const second = await postSetup(setup, 'facade/prepare', fields);
  assertEquals(await second.json(), result);
  assertThrows(() => Deno.statSync(facade.config), Deno.errors.NotFound);
  const edited = await postSetup(setup, 'facade/prepare', {
    ...fields,
    nodeId: 'edge_2',
  });
  const changed = await edited.json();
  assertEquals(changed.nodeId, 'edge_2');
  assert(changed.facadePin !== result.facadePin);
});

Deno.test('Home and two pending Facades enroll over mTLS after a Home restart', async () => {
  await using home = await setupNode('home');
  await using edge = await setupNode('facade');
  await using second = await setupNode('facade');
  const setup = await home.startSetup();
  const adminPort = freeSetupPort();
  const admin = `http://127.0.0.1:${adminPort}`;
  const created = await postSetup(setup, 'home', {
    ...setupHomeFields,
    adminPort,
  });
  assertEquals(created.status, 200, await created.text());
  const cookie = created.headers.get('Set-Cookie')!.split(';')[0];
  await home.process.waitLog(/admin-http: listening/);
  function pair(facadeCode: string, origin: string, authorized: boolean) {
    return fetch(admin + '/api/v1/facade/pair', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: origin,
        ...(authorized && { Cookie: cookie }),
      },
      body: JSON.stringify({ facadeCode }),
    });
  }
  const ids: string[] = [];
  for (
    const [node, facade] of [['edge_1', edge], ['edge_2', second]] as const
  ) {
    const edgeSetup = await facade.startSetup();
    const port = freeSetupPort();
    const prepare = await postSetup(edgeSetup, 'facade/prepare', {
      serverName: setupHomeFields.serverName,
      nodeId: node,
      url: `https://127.0.0.1:${port}`,
      linkPort: port,
      acme: 'off',
    });
    const prepared = await prepare.json();
    assertEquals(prepare.status, 200, JSON.stringify(prepared));
    const offered = decodeFacadePairingCode(prepared.facadeCode);
    const unauthorized = await pair(prepared.facadeCode, admin, false);
    assertEquals(unauthorized.status, 401);
    await unauthorized.body?.cancel();
    const foreign = await pair(
      prepared.facadeCode,
      'http://other.example',
      true,
    );
    assertEquals(foreign.status, 403);
    await foreign.body?.cancel();
    const response = await pair(prepared.facadeCode, admin, true);
    const paired = await response.json();
    assertEquals(response.status, 201, JSON.stringify(paired));
    assertEquals(paired.node, node);
    assertEquals(paired.restartRequired, true);
    ids.push(paired.id);
    const enrollment = decodeHomeEnrollmentCode(paired.homeCode);
    const wrongCode = encodeHomeEnrollmentCode({
      ...enrollment,
      homeCertPem: offered.facadeCertPem,
    });
    const invalid = await postSetup(edgeSetup, 'facade/complete', {
      homeCode: wrongCode,
    });
    assertEquals(invalid.status, 400);
    assertEquals((await invalid.json()).code, 'invalid_pairing_code');
    assertThrows(() => Deno.statSync(facade.config), Deno.errors.NotFound);
    const completed = await postSetup(edgeSetup, 'facade/complete', {
      homeCode: paired.homeCode,
    });
    assertEquals(completed.status, 200, await completed.text());
    await facade.process.waitLog(/facade: link\/local admin ready/);
    await assertSetupPortClosed(edgeSetup);
    const saved = parse(await Deno.readTextFile(facade.config)).facade as {
      pairfile: string;
      linkcacerts: string[];
      phase: string;
      replicatecredentials: boolean;
      allowstaleauth: boolean;
    };
    assertEquals(saved.phase, 'f2');
    assertEquals(saved.replicatecredentials, true);
    assertEquals(saved.allowstaleauth, true);
    assertEquals((await Deno.stat(saved.pairfile)).mode! & 0o777, 0o600);
    assertEquals(
      certificatePin(await Deno.readTextFile(saved.linkcacerts[0])),
      enrollment.bundle.homePin,
    );
  }
  const saved = parse(await Deno.readTextFile(home.config)).facade as {
    pairfile: string;
    linkcacerts: string[];
    nodes: string[];
    phase: string;
    outbound: string;
    replicatecredentials: boolean;
    allowstaleauth: boolean;
  };
  assertEquals(saved.nodes, ['edge_1', 'edge_2']);
  assertEquals(saved.phase, 'f2');
  assertEquals(saved.outbound, 'facade');
  assertEquals(saved.replicatecredentials, true);
  assertEquals(saved.allowstaleauth, true);
  assertEquals(saved.linkcacerts.length, 2);
  assert(saved.pairfile.endsWith(`pairing-${ids[1]}.json`));
  for (const id of ids) {
    const path = `${home.dir}/store/facade-tls/pairing-${id}.json`;
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
  }
  const restart = await home.start();
  await restart.waitLog(/admin-http: listening/);
  const deadline = Date.now() + 20_000;
  for (;;) {
    const body = await fetch(admin + '/api/v1/facade/status', {
      headers: { Cookie: cookie },
    }).then((reply) => reply.json());
    if (
      body.facade?.filter((entry: { state: string }) =>
        entry.state === 'paired'
      ).length === 2
    ) break;
    assert(
      Date.now() < deadline,
      `Both nodes must finish enrollment: ${
        JSON.stringify(body)
      }\n${restart.log}`,
    );
    await pause(50);
  }
  for (const facade of [edge, second]) {
    const [, port] = await facade.process.waitLog(
      /Listening on http:\/\/(?:0\.0\.0\.0|localhost|\[::\]):(\d+)/,
    );
    const response = await fetch(
      `http://127.0.0.1:${port}/_matrix/client/versions`,
    );
    assertEquals(response.status, 200);
    assert(Array.isArray((await response.json()).versions));
  }
});

Deno.test('Home setup validates before writing, signs in with a one-character password, and exits permanently', async () => {
  await using home = await setupNode('home');
  const setup = await home.startSetup();
  const status = await (await fetch(setup + setupApi + 'status')).json();
  assert(status.setupRequired);
  assertEquals(status.defaultRole, 'home');
  assertEquals(status.listenPort, Number(new URL(setup).port));
  assertEquals(status.adminPort, status.listenPort);
  assertEquals(status.adminBind, undefined);
  assertEquals(status.disk.tiersGiB, [1, 2, 5, 10, 25, 50]);
  const adminPort = freeSetupPort();
  const fields = { ...setupHomeFields, adminPort };
  const foreign = await postSetup(
    setup,
    'home',
    fields,
    'http://other.example',
  );
  assertEquals(foreign.status, 403);
  await foreign.body?.cancel();
  const invalid = await postSetup(setup, 'home', { ...fields, password: '' });
  assertEquals(invalid.status, 400);
  await invalid.body?.cancel();
  assertThrows(() => Deno.statSync(home.config), Deno.errors.NotFound);
  const response = await postSetup(setup, 'home', fields);
  const outcome = await response.text();
  assertEquals(response.status, 200, outcome);
  assertEquals(JSON.parse(outcome), {
    ok: true,
    role: 'home',
    adminPort,
    adminBind: fields.adminBind,
  });
  const cookie = response.headers.get('Set-Cookie')!;
  assert(
    /^communico_admin=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\//.test(
      cookie,
    ),
  );
  const info = parse(await Deno.readTextFile(home.config));
  assertEquals(info.admin, {
    users: ['@mira:haven.example'],
    http: { bind: '127.0.0.1', port: adminPort },
  });
  assertEquals(info.wellknown, { client: fields.publicUrl });
  assertEquals((await Deno.stat(home.config)).mode! & 0o777, 0o640);
  await home.process.waitLog(/admin-http: listening/);
  const admin = `http://127.0.0.1:${adminPort}`;
  const headers = { Cookie: cookie.split(';')[0] };
  const live = await fetch(admin + setupApi + 'status', {
    headers: { Origin: setup },
  });
  assertEquals(await live.json(), { setupRequired: false });
  assertEquals(live.headers.get('Access-Control-Allow-Origin'), setup);
  const { status: liveStatus } = await fetch(admin + '/api/v1/status', {
    headers,
  }).then((reply) => reply.json());
  assertEquals(liveStatus.server, fields.serverName);
  const { user } = await fetch(admin + '/api/v1/session', { headers }).then((
    reply,
  ) => reply.json());
  assertEquals(user.userId, '@mira:haven.example');
  assertEquals(user.displayName, 'Mira Chen');
  const livePost = await postSetup(admin, 'home', fields);
  assertEquals(livePost.status, 401);
  await livePost.body?.cancel();
  await assertSetupPortClosed(setup);
  const restarted = await home.start();
  await restarted.waitLog(/admin-http: listening/);
  assert(!restarted.log.includes('setup: open'));
  const restoredSession = await fetch(admin + '/api/v1/session', { headers })
    .then((reply) => reply.json());
  assert(restoredSession.authenticated);
});

Deno.test('a revoked facade can re-enroll under the same node ID with a new link certificate', async () => {
  await using home = await setupNode('home');
  await using first = await setupNode('facade');
  await using replacement = await setupNode('facade');
  const setup = await home.startSetup();
  const adminPort = freeSetupPort();
  const admin = `http://127.0.0.1:${adminPort}`;
  const created = await postSetup(setup, 'home', {
    ...setupHomeFields,
    adminPort,
  });
  assertEquals(created.status, 200, await created.text());
  const cookie = created.headers.get('Set-Cookie')!.split(';')[0];
  await home.process.waitLog(/admin-http: listening/);
  function adminRequest(route: string, body?: unknown) {
    return fetch(`${admin}/api/v1/facade/${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Cookie: cookie,
        Origin: admin,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function enroll(facade: typeof first) {
    const edge = await facade.startSetup();
    const port = freeSetupPort();
    const prepared = await postSetup(edge, 'facade/prepare', {
      serverName: setupHomeFields.serverName,
      nodeId: 'edge_1',
      url: `https://127.0.0.1:${port}`,
      linkPort: port,
      acme: 'off',
    });
    assertEquals(prepared.status, 200);
    const { facadeCode } = await prepared.json();
    const reply = await adminRequest('pair', { facadeCode });
    const { id, homeCode, code } = await reply.json();
    assertEquals(reply.status, 201, code);
    const completed = await postSetup(edge, 'facade/complete', { homeCode });
    assertEquals(completed.status, 200, await completed.text());
    await facade.process.waitLog(/facade: link\/local admin ready/);
    await assertSetupPortClosed(edge);
    return { id, pin: decodeFacadePairingCode(facadeCode).facadePin };
  }
  async function restartAndWait(id: string) {
    const server = await home.start();
    await server.waitLog(/admin-http: listening/);
    const deadline = Date.now() + 20_000;
    for (;;) {
      const { facade } = await adminRequest('status').then((r) => r.json());
      if (
        facade.some((entry: { id: string; state: string }) =>
          entry.id === id && entry.state === 'paired'
        )
      ) return server;
      assert(
        Date.now() < deadline,
        `Node was not paired after restart: ${
          JSON.stringify(facade)
        }\n${server.log}`,
      );
      await pause(50);
    }
  }
  const original = await enroll(first);
  const restarted = await restartAndWait(original.id);
  const userId = `@${setupHomeFields.username}:${setupHomeFields.serverName}`;
  const scopes = [`auth:${userId}`, `domain:${userId}`];
  const query = new URLSearchParams({ scopes: scopes.join(',') });
  const deadline = Date.now() + 20_000;
  for (;;) {
    const response = await adminRequest(`replication?${query}`);
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    if (
      scopes.every((scope) =>
        body.replication.streams.some((stream: {
          incarnation: string;
          scope: string;
          direction: string;
          ready: boolean;
        }) =>
          stream.incarnation === original.id && stream.scope === scope &&
          stream.direction === 'out' && stream.ready
        )
      )
    ) break;
    assert(
      Date.now() < deadline,
      `Facade must apply auth and domain scopes: ${
        JSON.stringify(body.replication)
      }\n${restarted.log.slice(-5000)}\n${first.process.log.slice(-5000)}`,
    );
    await pause(50);
  }
  const [, matrixPort] = await first.process.waitLog(
    /Listening on http:\/\/(?:0\.0\.0\.0|localhost|\[::\]):(\d+)/,
  );
  const login = await fetch(
    `http://127.0.0.1:${matrixPort}/_matrix/client/v3/login`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: setupHomeFields.username },
        password: setupHomeFields.password,
      }),
    },
  );
  const session = await login.json();
  assertEquals(login.status, 200, session.error);
  assertEquals(session.user_id, userId);
  assert(typeof session.access_token === 'string' && session.access_token);
  const revoked = await adminRequest('revoke', { pairing: original.id });
  assertEquals(revoked.status, 200, await revoked.text());
  await first.process.stop();
  const next = await enroll(replacement);
  assert(original.pin !== next.pin);
  const saved = parse(await Deno.readTextFile(home.config)).facade as {
    linkcacerts: string[];
    nodes: string[];
  };
  assertEquals(saved.nodes, ['edge_1']);
  for (const { id, pin } of [original, next]) {
    const path = `${home.dir}/store/facade-tls/peer-edge_1-${id}.crt`;
    assert(saved.linkcacerts.includes(path));
    assertEquals(certificatePin(await Deno.readTextFile(path)), pin);
  }
  await restartAndWait(next.id);
});

Deno.test('Home returns the enrollment code after publication even if inline reload fails', async () => {
  await using home = await setupNode('home', { configFailure: 'reload' });
  const setup = await home.startSetup();
  const adminPort = freeSetupPort();
  const admin = `http://127.0.0.1:${adminPort}`;
  const created = await postSetup(setup, 'home', {
    ...setupHomeFields,
    adminPort,
  });
  assertEquals(created.status, 200, await created.text());
  const cookie = created.headers.get('Set-Cookie')!.split(';')[0];
  await home.process.waitLog(/admin-http: listening/);
  const tls = await ensureLinkCertificate(
    `${home.dir}/peer`,
    'edge_1',
    '127.0.0.1',
  );
  const facadeCode = encodeFacadePairingCode({
    node: 'edge_1',
    url: 'https://127.0.0.1:8443',
    facadePin: tls.pin,
    facadeCertPem: tls.cert,
    acme: 'off',
  });
  const response = await fetch(`${admin}/api/v1/facade/pair`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      Origin: admin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ facadeCode }),
  });
  const { id, homeCode, restartRequired, code } = await response.json();
  assertEquals(response.status, 201, code);
  assertEquals(restartRequired, true);
  await home.process.waitLog(/config reload: .*overlay file not readable/);
  const { bundle } = decodeHomeEnrollmentCode(homeCode);
  assertEquals(bundle.id, id);
  const saved = parse(await Deno.readTextFile(home.config)).facade as {
    pairfile: string;
  };
  assertEquals((await Deno.stat(saved.pairfile)).mode! & 0o777, 0o600);
  assertEquals(JSON.parse(await Deno.readTextFile(saved.pairfile)), bundle);
});
