import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { X509Certificate } from 'node:crypto';
import { sha256 } from '#engine/tls/wire.ts';
import { adminCall } from '#tests/admin-client.ts';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';
import { facadeProcess } from '#tests/helpers/facade-process.ts';
import { fixtureLink } from '#tests/helpers/fixture-listeners.ts';
import { pause } from '#tests/helpers/server-process.ts';
import { facadeTls } from '#tests/support/facade-tls.ts';

const dir = Deno.env.get('MANAGED_TLS_TEST_DIR');
assert(dir && Deno.networkInterfaces().every(({ name }) => name === 'lo'));
const entrypoint = 'tests/integration/managed-tls/child.ts';
const read = (name: string) => Deno.readTextFile(`${dir}/${name}`);
const write = (name: string, value: string) =>
  Deno.writeTextFile(`${dir}/${name}`, value);
const orders = async () =>
  (await read('orders')).trim().split('\n').filter(Boolean);
async function moveClock(to: number) {
  await write('clock.next', String(to - Date.now()));
  await Deno.rename(`${dir}/clock.next`, `${dir}/clock`);
}
const path = '/_matrix/client/versions';
type Role = 'home' | 'facade';
type State = {
  active: { generation: number; spkiSha256: string } | null;
  pending: State['active'];
  leaf: { issue: number; serial: string } | null;
  nextRenewal: number | null;
  delivery: 'none' | 'pending' | 'acknowledged';
  lan: 'off' | 'waiting' | 'ready';
};
const socket = (role: Role) => `${dir}/${role}.sock`;
const call = (role: Role, op: string, body: unknown = {}) =>
  adminCall(socket(role), `facade/${op}`, body);
async function state(role: Role): Promise<State> {
  const reply = await call(role, 'tls/status');
  assertEquals(reply.status, 200);
  return reply.body.result;
}
async function wait<T>(label: string, probe: () => Promise<T | undefined>) {
  const deadline = Date.now() + 50_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await pause(150);
  }
  for (const role of ['home', 'facade'] as const) {
    const reply = await call(role, 'tls/status').catch(() => undefined);
    if (!reply) continue; // A role may deliberately be offline at this cut.
    const { status, body } = reply;
    const s = body.result;
    console.log(
      'trace',
      role,
      status,
      JSON.stringify(
        s && {
          mode: s.mode,
          state: s.state,
          pairing: s.pairing?.state,
          link: s.link.ready,
          exchanged: s.link.lastExchange !== null,
          listener: s.listener.ready,
          active: s.active?.generation,
          pending: s.pending?.generation,
          delivery: s.delivery,
          dueInMs: s.nextRenewal === null
            ? null
            : s.nextRenewal - Date.now() - Number(await read('clock')),
          lastError: s.lastError,
        },
      ),
    );
  }
  const counts: Record<string, number> = {};
  for (
    const event of (await read('trace')).trim().split('\n').filter(Boolean)
  ) {
    counts[event] = (counts[event] ?? 0) + 1;
  }
  console.log('trace wire counts', JSON.stringify(counts));
  throw new Error(
    `${label} deadline; orders=${(await orders()).join(',')}; validations=${
      (await read('validations')).trim().split('\n').filter(Boolean).length
    }`,
  );
}
async function curl(url: string, ...args: string[]) {
  const output = await new DiagnosticCommand('curl', {
    args: [
      '--disable',
      '--silent',
      '--show-error',
      '--max-time',
      '3',
      '--noproxy',
      '*',
      '-o',
      '/dev/null',
      ...args,
      url,
    ],
  }).output();
  return { code: output.code, text: new TextDecoder().decode(output.stdout) };
}
const trust = (
  file: string,
) => ['--cacert', `${dir}/${file}`, '--capath', `${dir}/empty`];
const edgeAddress = '--resolve';
async function matrixCall(
  role: Role,
  route: string,
  request: { token: string; logout?: boolean } | { device: string },
) {
  // Credentials go through stdin; a login response can contain a bearer.
  const args = [
    '--disable',
    '--silent',
    '--show-error',
    '--max-time',
    '15',
    '--noproxy',
    '*',
    '--resolve',
    `logical.test:443:${role === 'home' ? '192.168.90.2' : '127.0.0.2'}`,
    ...trust('issued.pem'),
    '--write-out',
    '%{http_code}',
  ];
  let input: string;
  if ('token' in request) {
    args.push('--config', '-');
    if (request.logout) args.push('--request', 'POST');
    input = `header = ${
      JSON.stringify('Authorization: Bearer ' + request.token)
    }\n`;
  } else {
    args.push('--json', '@-');
    input = JSON.stringify({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: 'alice' },
      password: 'pebble-fixture-password',
      device_id: request.device,
    });
  }
  const bodyFile = await Deno.makeTempFile({ dir, prefix: 'matrix-body-' });
  try {
    const child = new DiagnosticCommand('curl', {
      args: [
        ...args,
        '--output',
        bodyFile,
        `https://logical.test/_matrix/client/v3/${route}`,
      ],
      stdin: 'piped',
    }).spawn();
    const [output] = await Promise.all([
      child.output(),
      new Blob([input]).stream().pipeTo(child.stdin),
    ]);
    assertEquals(output.code, 0, `${role} ${route}: verified HTTPS`);
    return {
      status: Number(new TextDecoder().decode(output.stdout)),
      body: JSON.parse(await Deno.readTextFile(bodyFile)),
    };
  } finally {
    await Deno.remove(bodyFile);
  }
}

async function proofSameLogin() {
  for (const from of ['home', 'facade'] as const) {
    const to = from === 'home' ? 'facade' : 'home';
    const device = `pebble_${from}`;
    const login = await matrixCall(from, 'login', { device });
    assertEquals(login.status, 200, `${from} real password login`);
    const token = login.body.access_token;
    assert(typeof token === 'string' && token.length > 0, 'missing bearer');
    const expected = { user_id: '@alice:logical.test', device_id: device };
    for (const role of [from, to] as const) {
      const who = await matrixCall(role, 'account/whoami', { token });
      assertEquals(
        who.status,
        200,
        `${from} login on ${role}: same-login whoami`,
      );
      assertEquals(who.body, expected);
    }
    if (from === 'facade') {
      assertEquals(
        (await matrixCall(from, 'logout', { token, logout: true })).status,
        200,
      );
      await wait('home observes facade logout', async () => {
        const who = await matrixCall(to, 'account/whoami', { token });
        if (who.status === 401) return true;
        assertEquals(who.status, 200);
      });
    }
  }
  console.log(
    'verified LAN and facade HTTPS: same-login whoami both ways; home observed revoke',
  );
}

async function proofIncompleteBootstrap() {
  await wait('home device bootstrap applied before readiness', async () => {
    if (await read('home-device-bootstrap') === '1') return true;
  });
  const login = await matrixCall('home', 'login', { device: 'before_ready' });
  assertEquals(login.status, 200);
  const token = login.body.access_token;
  assert(typeof token === 'string' && token.length > 0, 'missing bearer');
  assertEquals(
    (await matrixCall('home', 'account/whoami', { token })).status,
    200,
  );
  const rejected = await matrixCall('facade', 'account/whoami', { token });
  assertEquals(rejected.status, 401);
  assertEquals(rejected.body.errcode, 'M_UNKNOWN_TOKEN');
  await write('hold-roaming', '0');
}

async function proofIncompatibleBootstrap() {
  await wait(
    'authenticated hello with a missing readiness capability',
    async () => {
      if (await read('incompatible-hello') === '1') return true;
    },
  );
  const login = await matrixCall('home', 'login', { device: 'incompatible' });
  assertEquals(login.status, 200);
  const token = login.body.access_token;
  assert(typeof token === 'string' && token.length > 0, 'missing bearer');
  assertEquals(
    (await matrixCall('home', 'account/whoami', { token })).status,
    200,
  );
  const rejected = await matrixCall('facade', 'account/whoami', { token });
  assert(
    rejected.status === 401 && rejected.body.errcode === 'M_UNKNOWN_TOKEN' ||
      rejected.status === 503 && rejected.body.errcode === 'M_UNAVAILABLE',
    JSON.stringify(rejected),
  );
  assertEquals(await read('home-device-bootstrap'), '0');
  await write('incompatible-roaming', '0');
  console.log('incompatible readiness capability keeps the login at Home');
}

async function served(role: Role = 'facade') {
  const reply = await curl(
    `https://logical.test${path}`,
    edgeAddress,
    `logical.test:443:${role === 'home' ? '192.168.90.2' : '127.0.0.2'}`,
    ...trust('issued.pem'),
    '-w',
    '%{http_code}\n%{certs}',
  );
  if (reply.code !== 0 || !reply.text.startsWith('200\n')) return;
  const pem = reply.text.match(
    /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/,
  );
  assert(pem, 'curl did not expose the verified leaf');
  const leaf = new X509Certificate(pem[0]);
  return {
    serial: leaf.serialNumber,
    fingerprint: sha256(leaf.raw),
    spki: sha256(leaf.publicKey.export({ format: 'der', type: 'spki' })),
  };
}
type Leaf = NonNullable<Awaited<ReturnType<typeof served>>>;
async function homeLeaf(leaf: Leaf, ack: boolean) {
  return await wait('home durable certificate delivery', async () => {
    const home = await state('home');
    if (
      home.leaf?.serial !== leaf.serial ||
      home.delivery !== (ack ? 'acknowledged' : 'pending')
    ) return;
    assertEquals(home.active?.spkiSha256, leaf.spki);
    // Check the exact DER in the protected home store, not just matching
    // serials or a response produced by the facade.
    const store = `${dir}/home/managed-tls`;
    for await (const file of Deno.readDir(store)) {
      if (!file.isFile || !file.name.startsWith('chain-')) continue;
      const chain = JSON.parse(
        await Deno.readTextFile(`${store}/${file.name}`),
      );
      if (sha256(new X509Certificate(chain.leaf).raw) === leaf.fingerprint) {
        return home;
      }
    }
    throw new Error('home acknowledged an absent or different leaf');
  });
}

async function waitForServedLeaf(role: Role, leaf: Leaf, label: string) {
  return await wait(label, async () => {
    const servedLeaf = await served(role);
    if (servedLeaf?.fingerprint === leaf.fingerprint) return servedLeaf;
  });
}
const report = (label: string, leaf: Leaf) =>
  console.log(
    `${label}: Matrix HTTPS 200 leaf=${leaf.fingerprint} spki=${leaf.spki}`,
  );
async function nextRenewal(leaf: Leaf) {
  return await wait('Pebble ARI window persisted', async () => {
    const edge = await state('facade');
    if (edge.leaf?.serial !== leaf.serial) return;
    const windows = (await read('ari-windows')).trim().split('\n');
    const configured = Number(
      windows.findLast((line) => line.startsWith(`${leaf.serial} `))?.split(
        ' ',
      )[1],
    );
    if (configured === edge.nextRenewal) return configured;
  });
}
const tls = await facadeTls();
const config = (role: Role) => `${dir}/${role}.toml`;
const bundlefile = `${dir}/pair.json`;
const start = (role: Role) =>
  facadeProcess(config(role), 'managed TLS fixture ready', [], { entrypoint });
let facade: Awaited<ReturnType<typeof start>> | undefined;
let home: Awaited<ReturnType<typeof start>> | undefined;
try {
  for (
    const name of [
      'clock',
      'drop-ack',
      'cut-link',
      'incompatible-hello',
      'home-roaming-complete',
      'facade-roaming-complete',
      'home-device-bootstrap',
    ]
  ) await write(name, '0');
  await write('incompatible-roaming', '1');
  await write('hold-roaming', '1');
  for (
    const name of [
      'orders',
      'validations',
      'lost-ack',
      'held-until',
      'unexpected',
      'trace',
      'ari-windows',
    ]
  ) await write(name, '');
  for (const role of ['home', 'facade'] as const) {
    await Deno.writeTextFile(
      config(role),
      `[server]\nname="logical.test"\nrole="${role}"\nport=0\n[store]\ndir="${dir}/${role}"\n[media]\nroot="${dir}/${role}-media"\n[admin]\nsocket="${
        socket(role)
      }"\n[federation]\nenabled=false\n[facade]\nphase="f2"\nnodeid="edge_a"\nurl="https://localhost:0"\nlinkport=0\nlinkcert="${tls.dir}/${role}.crt"\nlinkkey="${tls.dir}/${role}.key"\nlinkcacerts=["${tls.dir}/ca.crt"]\nacme="production"\nnotify="poll"\nreplicatecredentials=true\npollseconds=1\nreconnectmaxseconds=1\n` +
        (role === 'home'
          ? `nodes=["edge_a"]\npairfile="${bundlefile}"\n[lanhttps]\nbind="192.168.90.2"\n`
          : ''),
    );
  }
  facade = await start('facade');
  const port = await facade.port('link');
  await fixtureLink(config('home'), port);
  assertEquals((await call('facade', 'initialize')).status, 200);
  assertEquals((await call('facade', 'tls/rotate')).status, 404);
  home = await start('home');
  const homePort = await home.port('client');
  assertEquals(
    await curl(
      `http://home.home:${homePort}${path}`,
      '--resolve',
      `home.home:${homePort}:192.168.90.2`,
      '-w',
      '%{http_code}',
    ),
    { code: 0, text: '200' },
  );
  for (const denied of [path, '/v1/facade/tls/status']) {
    assertEquals(
      await curl(
        `http://logical.test${denied}`,
        '--resolve',
        'logical.test:80:127.0.0.2',
        '-w',
        '%{http_code}',
      ),
      { code: 0, text: '404' },
    );
  }
  for (const port of [80, 443]) {
    assertEquals((await curl(`http://192.168.90.2:${port}${path}`)).code, 7);
  }
  console.log(
    'ordinary .home HTTP 200; challenge-only non-ACME routes 404; no home HTTPS or ACME bind',
  );
  assertEquals(await orders(), []);
  assertEquals(
    (await call('home', 'pair', {
      node: 'edge_a',
      url: `https://localhost:${port}`,
      facadePin: tls.facadePin,
      expires: Date.now() + 300_000,
      bundlefile,
    })).status,
    200,
  );
  assertEquals((await call('facade', 'accept', { bundlefile })).status, 200);
  const first = await wait('initial verified facade HTTPS', served);
  assert(
    (await read('validations')).includes('HTTP-01 GET 200'),
    'missed real validator HTTP-01 GET',
  );
  assertEquals(
    (await curl(
      `https://logical.test${path}`,
      '--resolve',
      'logical.test:443:127.0.0.2',
      ...trust('api.pem'),
    )).code,
    60,
  );
  assertEquals(
    (await curl(
      `https://wrong.test${path}`,
      '--resolve',
      'wrong.test:443:127.0.0.2',
      ...trust('issued.pem'),
    )).code,
    60,
  );
  const initial = await homeLeaf(first, true);
  assertEquals(await orders(), ['new']);
  report('initial + home ACK', first);
  assertEquals(
    await wait('initial verified home LAN HTTPS', () => served('home')),
    first,
  );
  assertEquals((await state('home')).lan, 'ready');
  for (
    const denied of [
      '/.well-known/matrix/server',
      '/.well-known/acme-challenge/invalid',
      '/_matrix/federation/v1/version',
      '/_matrix/key/v2/server',
      '/v1/facade/tls/status',
      '/v1/facade/tls/rotate',
    ]
  ) {
    assertEquals(
      await curl(
        `https://logical.test${denied}`,
        '--resolve',
        'logical.test:443:192.168.90.2',
        ...trust('issued.pem'),
        '-w',
        '%{http_code}',
      ),
      { code: 0, text: '404' },
    );
  }

  await proofIncompatibleBootstrap();
  await proofIncompleteBootstrap();
  await wait('reciprocal complete roaming bootstrap', async () => {
    if (
      await read('home-roaming-complete') === '1' &&
      await read('facade-roaming-complete') === '1'
    ) return true;
  });
  await proofSameLogin();
  await write('cut-link', '1');
  await moveClock((await nextRenewal(first)) + 50);
  const renewed = await wait('home-away renewal', async () => {
    const leaf = await served();
    if (leaf && leaf.fingerprint !== first.fingerprint) return leaf;
  });
  assertEquals(renewed.spki, first.spki);
  assertEquals(await orders(), ['new', 'renewal']);
  await facade.stop();
  facade = await start('facade');
  assertEquals(await wait('renewal survives facade restart', served), renewed);
  assertEquals(await served('home'), first);
  // Stop the reconnecting home after the first post-commit ACK response is
  // lost so we can prove the leaf survived reopen while still unconfirmed.
  const issue = initial.leaf!.issue + 1;
  await write('drop-ack', String(issue));
  await write('cut-link', '0');
  await wait(
    'real ACK response lost at committed cut',
    async () => (await read('lost-ack')).trim() || undefined,
  );
  assertEquals((await state('facade')).delivery, 'acknowledged');
  await homeLeaf(renewed, false);
  assertEquals(
    await waitForServedLeaf('home', renewed, 'renewed LAN HTTPS before ACK'),
    renewed,
  );
  await home.stop();
  home = await start('home');
  await homeLeaf(renewed, false);
  await write('drop-ack', '0');
  await homeLeaf(renewed, true);
  assertEquals(await orders(), ['new', 'renewal']);
  report('offline renewal + facade restart + durable home ACK replay', renewed);

  const rotation = await call('home', 'tls/rotate');
  assertEquals(rotation.status, 200);
  assertEquals(await call('home', 'tls/rotate'), rotation);
  const candidate = rotation.body.result;
  assertNotEquals(candidate.spkiSha256, renewed.spki);
  const heldUntil = await wait(
    'candidate order persisted at Pebble',
    async () => Number((await read('held-until')).trim()) || undefined,
  );
  assertEquals(await orders(), ['new', 'renewal', 'new']);
  await facade.stop();
  facade = await start('facade');
  assertEquals(
    await wait('held rotation keeps previous leaf', served),
    renewed,
  );
  const due = await nextRenewal(renewed);
  assert(
    due < heldUntil,
    'fixture did not separate renewal and candidate clocks',
  );
  await moveClock(due + 50);
  const parked = await wait(
    'old key renews while rotation order parked',
    async () => {
      const leaf = await served();
      if (leaf && leaf.fingerprint !== renewed.fingerprint) return leaf;
    },
  );
  assertEquals(parked.spki, renewed.spki);
  await homeLeaf(parked, true);
  assertEquals(await orders(), ['new', 'renewal', 'new', 'renewal']);
  report('held rotation + old-key renewal', parked);
  // The renewed leaf's scheduled ARI dates must not supersede the candidate
  // before it can complete. Release only the persisted candidate poll.
  assert((await nextRenewal(parked)) > heldUntil + 50_000);
  await moveClock(heldUntil + 1000);
  const rotated = await wait(
    'same rotation order completes after release',
    async () => {
      const leaf = await served();
      if (leaf?.spki === candidate.spkiSha256) return leaf;
    },
  );
  const delivered = await homeLeaf(rotated, true);
  assertEquals(delivered.active, candidate);
  assertEquals(delivered.pending, null);
  await home.stop();
  home = await start('home');
  await homeLeaf(rotated, true);
  assertEquals(
    await wait('rotated LAN HTTPS after reopen', () => served('home')),
    rotated,
  );
  assertEquals(await orders(), ['new', 'renewal', 'new', 'renewal']);
  assertEquals(await read('unexpected'), '');
  report('same candidate + durable rotated leaf and ACK after reopen', rotated);
  console.log('PEBBLE MANAGED TLS OK');
} finally {
  try {
    await home?.dispose();
    await facade?.dispose();
  } finally {
    await tls.close();
  }
}
