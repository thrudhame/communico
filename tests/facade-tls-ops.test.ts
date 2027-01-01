import { assert, assertEquals } from '@std/assert';
import metadata from '#root/deno.json' with { type: 'json' };
import { startAdmin } from '#root/api/admin/index.ts';
import { tlsOperations } from '#root/api/admin/facade-tls.ts';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';
import { adminCall } from '#tests/admin-client.ts';
import { startHttp } from '#tests/http-app.ts';
import { facadeProcess } from '#tests/helpers/facade-process.ts';
import { fixtureLink } from '#tests/helpers/fixture-listeners.ts';
import { pause } from '#tests/helpers/server-process.ts';
import { facadeTls } from '#tests/support/facade-tls.ts';

Deno.test('home reports disabled managed TLS and refuses rotation on its Unix socket only', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'tls-ops-' });
  const http = await startHttp();
  try {
    const admin = await startAdmin(http.app, `${dir}/admin.sock`);
    try {
      for (const op of ['status', 'rotate']) {
        const response = await http.matrix(
          new Request(`http://localhost/v1/facade/tls/${op}`, {
            method: 'POST',
            body: '{}',
          }),
        );
        assertEquals(response.status, 404);
        await response.body?.cancel();
      }
      const status = await adminCall(admin.path, 'facade/tls/status');
      assertEquals(status.status, 200, 'TLS status is on the home Unix socket');
      assertEquals(status.body.result.role, 'home');
      assertEquals(status.body.result.mode, 'off');
      assertEquals(status.body.result.lan, 'off');
      const cli = async (...args: string[]) =>
        await new DiagnosticCommand(Deno.execPath(), {
          args: ['task', 'facade-tls', '--', ...args],
          env: { COMMUNICO_ADMIN_SOCKET: admin.path },
          stdout: 'piped',
          stderr: 'piped',
        }).output();
      const result = await cli('status');
      assertEquals(
        result.success,
        true,
        new TextDecoder().decode(result.stderr),
      );
      assertEquals(
        JSON.parse(new TextDecoder().decode(result.stdout)).role,
        'home',
      );
      assertEquals((await cli('status', 'extra')).success, false);
      assertEquals(
        (await adminCall(admin.path, 'facade/tls/rotate')).status,
        409,
      );
    } finally {
      await admin.shutdown();
    }
  } finally {
    await http.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('facade status is local and facade does not mount rotation', async () => {
  const tls = await facadeTls();
  const socket = `${tls.dir}/admin.sock`;
  const config = `${tls.dir}/facade.toml`;
  let edge: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  try {
    await Deno.writeTextFile(
      config,
      `[server]\nname="logical.test"\nrole="facade"\nport=0\n[store]\ndir="${tls.dir}/edge"\n[admin]\nsocket="${socket}"\n[federation]\nenabled=false\n[facade]\nphase="f2"\nnodeid="edge_a"\nurl="https://127.0.0.1:0"\nlinkport=0\nlinkcert="${tls.dir}/facade.crt"\nlinkkey="${tls.dir}/facade.key"\nlinkcacerts=["${tls.dir}/ca.crt"]\n`,
    );
    edge = await facadeProcess(config, 'facade: link/local admin ready');
    const status = await adminCall(socket, 'facade/tls/status');
    assertEquals(status.status, 200);
    assertEquals(status.body.result.role, 'facade');
    assertEquals(status.body.result.mode, 'off');
    assertEquals((await adminCall(socket, 'facade/tls/rotate')).status, 404);
  } finally {
    await edge?.dispose();
    await tls.close();
  }
});

Deno.test('paired home schedules one durable TLS key over its Unix socket without a CA', async (t) => {
  const tls = await facadeTls();
  const path = (side: string, ext: string) => `${tls.dir}/${side}.${ext}`;
  const socket = path('home', 'sock');
  const bundlefile = path('pair', 'json');
  let edge: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  let home: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  const startHome = () =>
    facadeProcess(path('home', 'toml'), 'federation: disabled');
  try {
    for (const role of ['home', 'facade']) {
      await Deno.writeTextFile(
        path(role, 'toml'),
        `[server]\nname="logical.test"\nrole="${role}"\nport=0\n[store]\ndir="${tls.dir}/${role}"\n[media]\nroot="${tls.dir}/${role}-media"\n[admin]\nsocket="${
          path(role, 'sock')
        }"\n[federation]\nenabled=false\n[facade]\nphase="f2"\nnodeid="edge_a"\nurl="https://127.0.0.1:0"\nlinkport=0\nlinkcert="${
          path(role, 'crt')
        }"\nlinkkey="${path(role, 'key')}"\nlinkcacerts=["${
          path('ca', 'crt')
        }"]\npollseconds=1\nreconnectmaxseconds=1\n` +
          (role === 'home'
            ? `nodes=["edge_a"]\npairfile="${bundlefile}"\nacme="production"\n`
            : ''),
      );
    }
    // Leave the facade off for this local scheduling test: no ACME requests.
    edge = await facadeProcess(
      path('facade', 'toml'),
      'facade: link/local admin ready',
    );
    const port = await edge.port('link');
    await fixtureLink(path('home', 'toml'), port);
    assertEquals(
      (await adminCall(path('facade', 'sock'), 'facade/initialize')).status,
      200,
    );
    home = await startHome();
    const status = async () =>
      (await adminCall(socket, 'facade/tls/status')).body.result;
    const fleet = async () =>
      (await adminCall(socket, 'facade/status')).body.result[0];
    const rotate = () => adminCall(socket, 'facade/tls/rotate');
    const paired = await adminCall(socket, 'facade/pair', {
      node: 'edge_a',
      url: `https://127.0.0.1:${port}`,
      facadePin: tls.facadePin,
      expires: Date.now() + 60000,
      bundlefile,
    });
    assertEquals(paired.status, 200);
    assertEquals(
      (await adminCall(path('facade', 'sock'), 'facade/accept', { bundlefile }))
        .status,
      200,
    );
    const deadline = Date.now() + 20000;
    while (true) {
      const observed = await status();
      if (observed.pairing?.state === 'paired' && observed.link.ready) break;
      if (Date.now() >= deadline) {
        throw new Error('home fixture did not enroll');
      }
      await pause(30);
    }
    const online = await fleet();
    assertEquals(online.id, paired.body.result.id);
    assertEquals(online.link.state, 'connected');
    assertEquals(online.version, metadata.version);
    assert(online.disk.availableBytes >= 0);
    assert(online.disk.availableBytes <= online.disk.totalBytes);
    assert(online.disk.observed <= online.link.lastContact);
    assert(online.link.lastContact <= online.asOf);
    assert(!JSON.stringify(online).includes(tls.dir));
    await edge.dispose();
    edge = undefined;

    await t.step('offline facade stops reporting a ready link', async () => {
      const until = Date.now() + 6000;
      while ((await status()).link.ready && Date.now() < until) await pause(40);
      assertEquals((await status()).link.ready, false);
      const offline = await fleet();
      assertEquals(offline.link.state, 'lost');
      assert(offline.link.lastContact >= online.link.lastContact);
      assertEquals(offline.version, metadata.version);
    });

    const replies = await Promise.all([rotate(), rotate()]);
    for (const response of replies) {
      assertEquals(
        response.status,
        200,
        'paired home must durably schedule TLS rotation',
      );
    }
    const intent = replies[0].body.result;
    assertEquals(intent.generation, 1);
    assertEquals(typeof intent.spkiSha256, 'string');
    assertEquals(replies[1].body.result, intent);
    assertEquals((await status()).pending, intent);
    assertEquals((await status()).active, null);
    await home.dispose();
    home = await startHome();
    const reopened = await rotate();
    assertEquals(reopened.status, 200);
    assertEquals(reopened.body.result, intent);
    assertEquals((await status()).pending, intent);
    await t.step(
      'cold home starts with an unconfirmed link while facade is offline',
      async () => {
        assertEquals((await status()).link.ready, false);
        const cold = await fleet();
        assertEquals(cold.link.state, 'unknown');
        assertEquals(cold.link.lastContact, null);
        assertEquals(cold.disk, null);
      },
    );
    await t.step(
      'wrong retained home pin reports an inventory diagnostic',
      async () => {
        await home?.dispose();
        home = undefined;
        const toml = path('home', 'toml');
        const text = await Deno.readTextFile(toml);
        await Deno.writeTextFile(
          toml,
          text.replace(path('home', 'crt'), path('facade', 'crt')).replace(
            path('home', 'key'),
            path('facade', 'key'),
          ),
        );
        home = await startHome();
        const result = await adminCall(socket, 'facade/tls/status');
        assertEquals(result.status, 200);
        assertEquals(result.body.result.lastError, 'bindingOrStorage');
        assertEquals(result.body.result.active, null);
        assertEquals(result.body.result.pending, null);
      },
    );
  } finally {
    await home?.dispose();
    await edge?.dispose();
    await tls.close();
  }
});

Deno.test('TLS status distinguishes missing key, storage failure and paused account', async (t) => {
  const profile = { name: 'logical.test', environment: 'production' } as const;
  const pairing = { id: 'fixture', state: 'paired' };
  const observe = (error?: 'bindingOrStorage' | 'userActionRequired') =>
    tlsOperations('facade', profile, () => Promise.resolve({ pairing, error }))
      ['/v1/facade/tls/status']({}) as Promise<
        { state: string; help: string | null }
      >;
  await t.step('storage is not an empty inventory', async () => {
    assertEquals((await observe()).state, 'noHomeKey');
    assertEquals((await observe('bindingOrStorage')).state, 'renewalFailed');
  });
  await t.step('CA help points to the legal repository', async () => {
    assertEquals(
      (await observe('userActionRequired')).help,
      'https://letsencrypt.org/repository/',
    );
  });
});
