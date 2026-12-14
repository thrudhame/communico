import { assert } from '@std/assert';
import { X509Certificate } from 'node:crypto';
import { pathfinder } from '@pathfinder/pathfinder';
import { startAdmin } from '#root/api/admin/index.ts';
import { startFacade } from '#root/api/facade.ts';
import {
  observeHomeLanTls,
  startHomeLanHttps,
} from '#root/api/home-lan-https.ts';
import { ServerLifetime } from '#root/api/server-lifetime.ts';
import { closeApp, openApp } from '#engine/app.ts';
import { appPort, config, configuredTlsProfile } from '#engine/config.ts';
import { startHomeLinks } from '#engine/facade/home.ts';
import { JournalClient } from '#engine/facade/client.ts';
import { ROAMING_READY_CAPABILITY } from '#engine/facade/protocol.ts';
import { LinkClient } from '#engine/facade/transport.ts';
import { hashPassword } from '#engine/tenant/users.ts';
import { managedTlsPolicy } from '#engine/tls/certificates.ts';
import { TLS_EXCHANGE } from '#engine/tls/wire.ts';
import { observeFixtureListeners } from '#tests/helpers/fixture-listeners.ts';

// Launched by acceptance.ts, whose children share the verified namespace.
const dir = Deno.env.get('MANAGED_TLS_TEST_DIR');
assert(dir);
const read = (file: string) => Deno.readTextFileSync(`${dir}/${file}`);
const append = (file: string, line: string) =>
  Deno.writeTextFileSync(`${dir}/${file}`, line + '\n', { append: true });
const apiRoots = [read('api.pem')];
const issuedRoots = [read('issued.pem')];
const api = 'https://localhost:14000';
const management = 'https://localhost:15000';
const now = () => Date.now() + Number(read('clock'));
const edge = config().server.role === 'facade';
observeFixtureListeners();

// Observe only the result of the real challenge handler. No request path,
// challenge material, CSR, or link credentials go to the verdict log.
Deno.serve = new Proxy(Deno.serve, {
  apply(serve, receiver, args) {
    if (args[0]?.port === 80) {
      assert(edge && args[0].hostname === '127.0.0.2');
      const handle = args[1] as Deno.ServeHandler;
      args[1] = async (req: Request, info: Deno.ServeHandlerInfo) => {
        const response = await handle(req, info);
        if (
          new URL(req.url).pathname.startsWith('/.well-known/acme-challenge/')
        ) {
          const host = req.headers.get('host');
          const name = config().server.name;
          append(
            'trace',
            `validator ${
              host === name
                ? 'bare'
                : host === `${name}:80`
                ? 'default-port'
                : 'other'
            } ${response.status}`,
          );
        }
        if (response.status === 200) append('validations', 'HTTP-01 GET 200');
        return response;
      };
    }
    return Reflect.apply(serve, receiver, args);
  },
});

const realFetch = globalThis.fetch;
const manager = edge ? Deno.createHttpClient({ caCerts: apiRoots }) : undefined;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!edge || url.origin !== api || !init || init.redirect !== 'error') {
    append('unexpected', 'unexpected outbound HTTP');
    throw new Error('unexpected managed TLS fixture outbound HTTP');
  }
  const route = ['/dir', '/nonce-plz', '/sign-me-up', '/order-plz'].find(
    (part) => part === url.pathname,
  ) ?? (url.pathname.startsWith('/draft-ietf-acme-ari-03/renewalInfo/')
    ? 'ari'
    : 'resource');
  const response = await realFetch(input, init).catch((error) => {
    append(
      'trace',
      `ca ${route} ${error.name} ${
        /cert/i.test(error.message)
          ? 'cert'
          : /connect/i.test(error.message)
          ? 'connect'
          : 'other'
      }`,
    );
    throw error;
  });
  append('trace', `ca ${route} ${response.status}`);
  if (route === '/dir' && response.ok) {
    const directory = await response.json();
    // Pebble v2.8.0 advertises inline placeholder terms. Adapt only this
    // non-fetched metadata to the production client's HTTPS-only contract;
    // the CA still supplies every endpoint and checks real account assent.
    assert(
      directory.meta?.termsOfService ===
        'data:text/plain,Do%20what%20thou%20wilt',
    );
    directory.meta.termsOfService = `${api}/terms`;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(JSON.stringify(directory), {
      status: response.status,
      headers,
    });
  }
  if (url.pathname === '/order-plz' && response.status === 201) {
    const lines = read('orders').trim().split('\n').filter(Boolean);
    const jws = JSON.parse(String(init.body));
    const payload = JSON.parse(
      atob(jws.payload.replaceAll('-', '+').replaceAll('_', '/')),
    );
    append('orders', payload.replaces ? 'renewal' : 'new');
    if (lines.length === 2) {
      // Let the real CA create and return the exact candidate order but defer
      // polling it. The production scheduler must persist and park this cut.
      const headers = new Headers(response.headers);
      headers.set('retry-after', '140');
      append('held-until', String(now() + 140_000));
      return new Response(response.body, { status: response.status, headers });
    }
  }
  if (
    response.ok &&
    response.headers.get('content-type')?.startsWith(
      'application/pem-certificate-chain',
    )
  ) {
    const chain = await response.clone().text();
    const leaf = chain.match(
      /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/,
    );
    assert(leaf);
    // The parked candidate must get a full poll window before the old key
    // becomes due again. Give the fourth issued leaf a later Pebble window.
    const orderCount = read('orders').trim().split('\n').length;
    const start = now() + (orderCount === 4 ? 300_000 : 45_000);
    const ari = await realFetch(`${management}/set-renewal-info/`, {
      method: 'POST',
      client: manager,
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify({
        Certificate: leaf[0],
        ARIResponse: JSON.stringify({
          suggestedWindow: {
            start: new Date(start).toISOString(),
            end: new Date(start + 1000).toISOString(),
          },
        }),
      }),
    });
    await ari.body?.cancel();
    assert(ari.ok, 'Pebble ARI setup failed');
    append(
      'ari-windows',
      `${new X509Certificate(leaf[0]).serialNumber} ${start}`,
    );
  }
  return response;
};

const dial = LinkClient.prototype.fetch;
const push = JournalClient.prototype.push;
JournalClient.prototype.push = async function (stream, ...args) {
  if (stream.stream.startsWith('roaming:v6:') && read('hold-roaming') === '1') {
    throw new Error('fixture holds the home readiness cut');
  }
  const result = await push.call(this, stream, ...args);
  if (stream.stream.startsWith('roaming:v4:')) {
    append('trace', `home key ACK ${result.applied.sequence}`);
  }
  if (stream.stream.startsWith('roaming:v3:') && result.applied.sequence >= 1) {
    await Deno.writeTextFile(`${dir}/home-device-bootstrap`, '1');
  }
  if (
    stream.stream.startsWith('roaming:v6:') && result.applied.sequence === 1
  ) {
    await Deno.writeTextFile(`${dir}/home-roaming-complete`, '1');
  }
  return result;
};
const pull = JournalClient.prototype.pull;
JournalClient.prototype.pull = function (stream, ...args) {
  if (stream.stream.startsWith('roaming:v6:') && read('hold-roaming') === '1') {
    return Promise.reject(new Error('fixture holds the facade readiness cut'));
  }
  return pull.call(this, stream, ...args);
};
const acknowledge = JournalClient.prototype.ack;
JournalClient.prototype.ack = async function (stream, ...args) {
  const result = await acknowledge.call(this, stream, ...args);
  if (stream.stream.startsWith('roaming:v4:')) {
    append('trace', `facade key ACK ${result.applied.sequence}`);
  }
  if (
    stream.stream.startsWith('roaming:v6:') && result.applied.sequence === 1
  ) {
    await Deno.writeTextFile(`${dir}/facade-roaming-complete`, '1');
  }
  return result;
};
LinkClient.prototype.fetch = async function (path, init) {
  if (edge) {
    append('unexpected', 'facade initiated a link dial');
    throw new Error('facade initiated a link dial');
  }
  if (path.endsWith('notices')) throw new Error('notices disabled in fixture');
  if (read('cut-link').trim() === '1') throw new Error('link cut in fixture');
  if (path.endsWith('/hello') && read('incompatible-roaming') === '1') {
    const headers = new Headers(init?.headers);
    const raw = headers.get('x-communico-link');
    assert(raw);
    const envelope = JSON.parse(raw);
    envelope.supported = envelope.supported.filter(
      function supportsBeforeReady(entry: typeof ROAMING_READY_CAPABILITY) {
        return entry.type !== ROAMING_READY_CAPABILITY.type ||
          entry.version !== ROAMING_READY_CAPABILITY.version;
      },
    );
    headers.set('x-communico-link', JSON.stringify(envelope));
    const response = await dial.call(this, path, {
      ...init,
      headers,
    });
    if (response.ok) await Deno.writeTextFile(`${dir}/incompatible-hello`, '1');
    return response;
  }
  const ack = path.endsWith(TLS_EXCHANGE) && init?.body &&
    JSON.parse(String(init.body)).ack?.issue;
  const drop = Number(read('drop-ack'));
  if (drop && ack === drop && read('lost-ack').trim()) {
    throw new Error('fixture awaiting permission to replay ACK');
  }
  const exchange = path.endsWith(TLS_EXCHANGE);
  const response = await dial.call(this, path, init).catch((error) => {
    if (exchange) append('trace', `exchange ${error.name}`);
    throw error;
  });
  if (exchange) append('trace', `exchange ${response.status}`);
  if (drop && ack === drop && response.ok) {
    await response.body?.cancel();
    append('lost-ack', String(ack));
    throw new Error('fixture dropped response after successful ACK');
  }
  return response;
};
LinkClient.prototype.websocket = function () {
  if (edge) append('unexpected', 'facade initiated a notice dial');
  return Promise.reject(new Error('notices disabled in fixture'));
};

const lifetime = new ServerLifetime();
const fixture = {
  https: { transport: 'tcp' as const, hostname: '127.0.0.2', port: 443 },
  challenge: { transport: 'tcp' as const, hostname: '127.0.0.2', port: 80 },
  apiRoots,
  issuedRoots,
  directory: `${api}/dir`,
  now,
  random: () => 0,
};
const fail = (error: unknown) => {
  console.error(error);
  Deno.exit(1);
};
let close: () => Promise<void>;
if (edge) {
  const facade = await startFacade(lifetime, fail, fixture);
  close = async () => {
    await facade.admin.shutdown();
    await facade.drainManaged();
    await facade.close();
    manager?.close();
  };
} else {
  await Deno.mkdir(config().media.root, { recursive: true });
  const profile = configuredTlsProfile();
  assert(profile);
  const app = await openApp();
  await app.tenant.tx(async function seedRoamingAccount(tx) {
    if (await tx.users.byLocalpart('alice')) return;
    await tx.users.insert('alice', 'Alice');
    await tx.credentials.set('alice', hashPassword('pebble-fixture-password'));
  });
  const links = await startHomeLinks(
    app,
    undefined,
    managedTlsPolicy(profile, fixture),
  );
  const matrix = await pathfinder({
    roots: ['api/endpoints/matrix/'],
    app: { sessionIngress: app },
  });
  const lan = startHomeLanHttps(links, matrix);
  const admin = await startAdmin(app, undefined, lifetime, {
    ...links,
    tlsStatus() {
      return observeHomeLanTls(links, lan);
    },
  });
  const http = Deno.serve({
    hostname: '192.168.90.2',
    port: appPort(),
    signal: lifetime.controller.signal,
  }, lifetime.wrap('cs', matrix));
  close = async () => {
    await admin.shutdown();
    await http.finished;
    await lan?.close();
    await links.close();
    await closeApp();
  };
}
Deno.addSignalListener('SIGTERM', () => {
  lifetime.abort();
  void close().then(() => {
    console.log('shutdown: store closed');
    Deno.exit(0);
  }, fail);
});
console.log('managed TLS fixture ready');
