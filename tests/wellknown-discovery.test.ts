import { assertEquals } from '@std/assert';
import { adminCall } from './admin-client.ts';
import { facadeProcess } from './helpers/facade-process.ts';
import { fixtureLink } from './helpers/fixture-listeners.ts';
import { facadeTls } from './support/facade-tls.ts';

function settings(dir: string, side: string) {
  return `[server]\nname="logical.test"\nport=0\n` +
    (side === 'standalone' ? '' : `role="${side}"\n`) +
    `[store]\ndir="${dir}/${side}-store"\n` +
    `[media]\nroot="${dir}/${side}-media"\n` +
    `[admin]\nsocket="${dir}/${side}.sock"\n` +
    `[federation]\nenabled=false\nserveserverwellknown=true\n` +
    (side === 'facade' ? 'wellknown="fed.edge.test:9448"\n' : '') +
    `[wellknown]\nclient="https://${side}.test/client/"\n` +
    `clientmaxage=600\n` +
    `clientextra='{"org.example.discovery":{"options":[true,42,null]}}'\n`;
}

async function discovery(t: Deno.TestContext, port: number, side: string) {
  const get = (name: string) =>
    fetch(`http://127.0.0.1:${port}/.well-known/matrix/${name}`, {
      headers: { Origin: 'https://web-client.test' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
  await t.step(`${side}: server document`, async () => {
    const res = await get('server');
    const body = await res.json();
    assertEquals(res.status, 200);
    assertEquals(res.headers.get('content-type'), 'application/json');
    assertEquals(res.headers.get('cache-control'), 'max-age=86400');
    assertEquals(body, {
      'm.server': side === 'facade' ? 'fed.edge.test:9448' : 'logical.test:443',
    });
  });
  await t.step(`${side}: client document`, async () => {
    const res = await get('client');
    const body = await res.json();
    assertEquals(res.status, 200);
    assertEquals(res.headers.get('content-type'), 'application/json');
    assertEquals(res.headers.get('cache-control'), 'max-age=600');
    assertEquals(res.headers.get('access-control-allow-origin'), '*');
    assertEquals(body, {
      'm.homeserver': { base_url: `https://${side}.test/client/` },
      'org.example.discovery': { options: [true, 42, null] },
    });
  });
}

Deno.test('well-known discovery: standalone home without a facade', async (t) => {
  const dir = await Deno.makeTempDir();
  let home: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  try {
    const file = `${dir}/standalone.toml`;
    await Deno.writeTextFile(file, settings(dir, 'standalone'));
    home = await facadeProcess(file, 'federation: disabled');
    await discovery(t, await home.port('client'), 'standalone');
    await home.stop();
  } finally {
    await home?.dispose();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('well-known discovery: linked home and cold offline facade serve local config', async (t) => {
  const tls = await facadeTls();
  const { dir } = tls;
  const file = (side: string) => `${dir}/${side}.toml`;
  const socket = (side: string) => `${dir}/${side}.sock`;
  const bundlefile = `${dir}/bundle.json`;
  let home: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  let edge: Awaited<ReturnType<typeof facadeProcess>> | undefined;
  try {
    for (const side of ['home', 'facade']) {
      await Deno.writeTextFile(
        file(side),
        settings(dir, side) +
          `[facade]\nnodeid="edge_a"\nurl="https://127.0.0.1:0"\nlinkport=0\n` +
          `linkcert="${dir}/${side}.crt"\nlinkkey="${dir}/${side}.key"\n` +
          `linkcacerts=["${dir}/ca.crt"]\n` +
          (side === 'home'
            ? `nodes=["edge_a"]\npairfile="${bundlefile}"\n`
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
    home = await facadeProcess(file('home'), 'federation: disabled');
    assertEquals(
      (await adminCall(socket('home'), 'facade/pair', {
        node: 'edge_a',
        url: `https://127.0.0.1:${linkPort}`,
        facadePin: tls.facadePin,
        expires: Date.now() + 60_000,
        bundlefile,
      })).status,
      200,
    );
    assertEquals(
      (await adminCall(socket('facade'), 'facade/accept', { bundlefile }))
        .status,
      200,
    );
    // Acceptance saves the bundle; the linked peers still have to finish
    // enrollment before the facade binds its public listener.
    await edge.port('client');
    await discovery(t, await home.port('client'), 'home');
    await home.stop();
    await edge.stop();
    edge = await facadeProcess(
      file('facade'),
      'facade: link/local admin ready',
    );
    await discovery(t, await edge.port('client'), 'facade');
    await edge.stop();
  } finally {
    await home?.dispose();
    await edge?.dispose();
    await tls.close();
  }
});
