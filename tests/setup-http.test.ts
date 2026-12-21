import { assert, assertEquals, assertThrows } from '@std/assert';
import { parse } from '@std/toml';
import { listenForSetup } from '#root/api/setup/server.ts';
import { decodeFacadePairingCode } from '#root/api/setup/pairing-code.ts';
import {
  decodeHomeEnrollmentCode,
  encodeHomeEnrollmentCode,
} from '#root/api/setup/pairing-code.ts';
import { certificatePin } from '#engine/facade/identity.ts';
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
    };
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
  };
  assertEquals(saved.nodes, ['edge_1', 'edge_2']);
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
