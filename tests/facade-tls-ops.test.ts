import { assertEquals } from '@std/assert';
import { startAdmin } from '#root/api/admin/index.ts';
import { adminCall } from '#tests/admin-client.ts';
import { startHttp } from '#tests/http-app.ts';
import { facadeProcess } from '#tests/helpers/facade-process.ts';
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
