import { assert, assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import { request } from 'node:https';
import { Server } from 'node:net';
import { adminCall } from '#tests/admin-client.ts';
import { startFacade } from '#root/api/facade.ts';
import { ServerLifetime } from '#root/api/server-lifetime.ts';
import { config, setConfigForTests } from '#engine/config.ts';
import { openJournalClient } from '#engine/facade/client.ts';
import { enrollLink } from '#engine/facade/link.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { LINK_CAPABILITIES } from '#engine/facade/protocol.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { csrFor, managedTlsPolicy } from '#engine/tls/certificates.ts';
import { ManagedTls } from '#engine/tls/custody.ts';
import { DiagnosticCommand } from './helpers/child-diagnostics.ts';
import { pause } from './helpers/server-process.ts';
import { facadeTls } from './support/facade-tls.ts';
import { connect } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { managedFacadeBinds } from '#root/api/facade-tls.ts';
import { ManagedHttps } from '#root/api/managed-https.ts';
import type { ServingMaterial } from '#engine/tls/custody.ts';
import {
  generateServingKey,
  servingKey,
  validateChainIdentity,
} from '#engine/tls/files.ts';

const name = 'logical.test';
const node = 'edge_a';

// Offline signing for the serving test, not an ACME CA or a TLS bypass. The
// production acceptance of ACME issuance is a separate Pebble gate.
async function issueFixture(dir: string, pkcs8: string) {
  const csr = await csrFor(pkcs8, name, AbortSignal.timeout(5000));
  await Deno.writeFile(`${dir}/matrix.csr`, Buffer.from(csr, 'base64url'));
  await Deno.writeTextFile(
    `${dir}/matrix.ext`,
    `subjectAltName=DNS:${name}\nextendedKeyUsage=serverAuth\n`,
  );
  const result = await new DiagnosticCommand('openssl', {
    args: [
      'x509',
      '-req',
      '-in',
      'matrix.csr',
      '-inform',
      'DER',
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '1',
      '-extfile',
      'matrix.ext',
    ],
    cwd: dir,
    stdout: 'piped',
    stderr: 'piped',
  }).output();
  assert(result.success, new TextDecoder().decode(result.stderr));
  return { leaf: new TextDecoder().decode(result.stdout), intermediates: [] };
}

function verifiedVersions(port: number, ca: string[]) {
  return new Promise<number>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      servername: name,
      port,
      headers: { host: name },
      path: '/_matrix/client/versions',
      ca,
      agent: false,
      signal: AbortSignal.timeout(5000),
    }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode!));
      res.once('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

function verifiedResponse(port: number, ca: string[]) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      servername: name,
      port,
      ca,
      agent: false,
      signal: AbortSignal.timeout(5000),
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (part) => body += part);
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

Deno.test('managed facade pairs on mTLS before serving verified HTTPS without manual Matrix TLS files', async () => {
  const tls = await facadeTls();
  const lifetime = new ServerLifetime();
  let edge: Awaited<ReturnType<typeof startFacade>> | undefined;
  let linkPort = 0;
  let matrixPort = 0;
  const originalServe = Deno.serve;
  const originalListen = Server.prototype.listen;
  const originalServing = ManagedTls.prototype.serving;
  let failRead = false;
  const store = { ...config().store, dir: `${tls.dir}/home-store` };
  const home = await openStore(store, {
    schemas: { server: serverSchema, tenant: tenantSchema },
  });
  try {
    setConfigForTests({
      server: { role: 'facade', name, port: 0 },
      facade: {
        phase: 'f2',
        nodeid: node,
        url: 'https://127.0.0.1:0',
        linkport: 0,
        linkcert: `${tls.dir}/facade.crt`,
        linkkey: `${tls.dir}/facade.key`,
        linkcacerts: [`${tls.dir}/ca.crt`],
      },
      admin: { socket: `${tls.dir}/edge.sock` },
      federation: { enabled: false },
      media: { root: `${tls.dir}/edge-media` },
    });
    Object.assign(config().store, { dir: `${tls.dir}/edge-store` });
    // The same test tree executes PR 2, whose schema lacks the new setting.
    // Set the intent after loading and insist on the final socket outcome.
    const settings = config().facade;
    Object.assign(settings, { acme: 'production' });
    Server.prototype.listen = new Proxy(originalListen, {
      apply(listen, server, args) {
        server.once('listening', () => {
          const address = server.address();
          if (address && typeof address !== 'string') {
            linkPort = address.port;
            Object.assign(settings, { url: `https://127.0.0.1:${linkPort}` });
          }
        });
        return Reflect.apply(listen, server, args);
      },
    });
    Deno.serve = new Proxy(originalServe, {
      apply(serve, receiver, args) {
        const server = Reflect.apply(serve, receiver, args);
        if (args[0]?.cert && 'port' in server.addr) {
          matrixPort = server.addr.port;
        }
        return server;
      },
    });
    const tenant = await openTenant(home, name, { create: true });
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      tls.homePin,
    );
    const start: (
      lifetime: ServerLifetime,
      fail: (error: unknown) => never,
      fixture: {
        https: Deno.NetAddr;
        challenge: Deno.NetAddr;
        apiRoots: string[];
        issuedRoots: string[];
        directory: string;
      },
    ) => ReturnType<typeof startFacade> = startFacade;
    edge = await start(lifetime, (error) => {
      throw error;
    }, {
      https: { hostname: '127.0.0.1', port: 0, transport: 'tcp' },
      challenge: { hostname: '127.0.0.1', port: 0, transport: 'tcp' },
      apiRoots: tls.home.ca,
      issuedRoots: tls.home.ca,
      directory: 'https://127.0.0.1:1/unused',
    });
    assert(linkPort, 'link is already listening before public TLS');
    assertEquals(matrixPort, 0);
    await edge.runtime.initialize();
    const grant = await hp.create({
      node,
      url: settings.url,
      facadePin: tls.facadePin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await (await edge.runtime.pairings()).accept(grant);
    await enrollLink(hp, grant.id, tls.home, grant.secret);
    const client = await openJournalClient(hp, grant.id, tls.home);
    assert(client);
    const hello = await client.hello();
    assert(hello.revision > 0, 'authenticated home sees an enrolled replica');
    assertEquals((await edge.runtime.status()).enrolled, true);
    // Deliberately exercise the authenticated transfer and durable issue
    // pointer. The baseline can enroll, but cannot negotiate managed TLS.
    if (hello.managedTls) {
      const policy = managedTlsPolicy(hello.managedTls, {
        issuedRoots: tls.home.ca,
      });
      const owner = await ManagedTls.open({
        ...policy,
        role: 'home',
        storeDir: store.dir,
        db: await home.server(),
        pairings: hp,
        configuredNodes: [node],
      });
      await owner.reconcile(client, hello.managedTls);
      const pairings = await edge.runtime.pairings();
      const active = await pairings.active();
      const custody = await ManagedTls.open({
        ...policy,
        role: 'facade',
        db: edge.runtime.server,
        storeDir: config().store.dir,
        pairings,
      });
      const cut = await custody.issuance(active);
      assert(cut, 'home key is durable at facade after transfer');
      await custody.publish(
        active,
        cut,
        await issueFixture(tls.dir, cut.pkcs8),
      );
      const deadline = performance.now() + 5000;
      while (matrixPort === 0 && performance.now() < deadline) await pause(10);
    }
    const status = matrixPort
      ? await verifiedVersions(matrixPort, tls.home.ca)
      : 'no managed HTTPS listener';
    assertEquals(status, 200, 'verified Matrix HTTPS after normal pairing');
    ManagedTls.prototype.serving = function (...args) {
      if (failRead) {
        return Promise.reject(new Error('fixture material read failed'));
      }
      return originalServing.apply(this, args);
    };
    const observe = async () =>
      (await adminCall(`${tls.dir}/edge.sock`, 'facade/tls/status')).body
        .result;
    const until = async (
      matches: (state: Awaited<ReturnType<typeof observe>>) => boolean,
    ) => {
      const end = performance.now() + 5000;
      do {
        const result = await observe();
        if (matches(result)) return result;
        await pause(40);
      } while (performance.now() < end);
      throw new Error('fixture listener status did not recover');
    };
    const before = await observe();
    failRead = true;
    await until((state) => state.lastError === 'material');
    failRead = false;
    const recovered = await until((state) => state.lastError !== 'material');
    assertEquals(recovered.listener, before.listener);
    const originalCurrentTls = edge.runtime.currentTls;
    try {
      edge.runtime.currentTls = () => Promise.resolve(undefined);
      const retired = await observe();
      assertEquals(retired.pairing, null);
      assertEquals(retired.link.ready, false);
      assertEquals(retired.active, null);
      assertEquals(retired.leaf, null);
    } finally {
      edge.runtime.currentTls = originalCurrentTls;
    }
  } finally {
    ManagedTls.prototype.serving = originalServing;
    Deno.serve = originalServe;
    Server.prototype.listen = originalListen;
    lifetime.abort();
    await edge?.admin.shutdown();
    await edge?.close();
    await home.close();
    setConfigForTests({});
    await tls.close();
  }
});

async function socketFixture(
  tls: Awaited<ReturnType<typeof facadeTls>>,
  seconds?: number,
) {
  const bytes = await generateServingKey();
  const pkcs8 = Buffer.from(bytes).toString('base64');
  let cert: string;
  if (seconds === undefined) cert = (await issueFixture(tls.dir, pkcs8)).leaf;
  else {
    const csr = await csrFor(pkcs8, name, AbortSignal.timeout(5000));
    await Deno.writeFile(`${tls.dir}/timed.der`, Buffer.from(csr, 'base64url'));
    await Deno.writeTextFile(
      `${tls.dir}/ca.conf`,
      `
[ca]
default_ca = fixture
[fixture]
database = timed.index
serial = timed.serial
new_certs_dir = .
certificate = ca.crt
private_key = ca.key
default_md = sha256
policy = any
x509_extensions = serving
[any]
commonName = optional
[serving]
subjectAltName = DNS:${name}
extendedKeyUsage = serverAuth
`,
    );
    await Deno.writeTextFile(`${tls.dir}/timed.index`, '');
    await Deno.writeTextFile(`${tls.dir}/timed.serial`, 'AB\n');
    const timestamp = (ms: number) =>
      new Date(ms).toISOString().slice(2, 19).replace(/[-:T]/g, '') + 'Z';
    const now = Date.now();
    const signed = await new DiagnosticCommand('openssl', {
      args: [
        'ca',
        '-batch',
        '-notext',
        '-config',
        'ca.conf',
        '-inform',
        'DER',
        '-in',
        'timed.der',
        '-startdate',
        timestamp(now - 60000),
        '-enddate',
        timestamp(now + seconds * 1000),
      ],
      cwd: tls.dir,
      stdout: 'piped',
      stderr: 'piped',
    }).output();
    assert(signed.success, new TextDecoder().decode(signed.stderr));
    cert = new TextDecoder().decode(signed.stdout);
  }
  const chain = { leaf: cert, intermediates: [] };
  validateChainIdentity(chain, name, servingKey(bytes).keyId, Date.now());
  const profile = { name, environment: 'production' } as const;
  await managedTlsPolicy(profile, { issuedRoots: tls.home.ca }).validate(
    chain,
    profile,
  );
  // The role composition above proves real custody. The owner test constructs
  // its isolated input after the same cryptographic validation.
  return Object.freeze({
    issue: seconds === undefined ? 1 : 2,
    cert,
    key: `-----BEGIN PRIVATE KEY-----\n${
      pkcs8.match(/.{1,64}/g)!.join('\n')
    }\n-----END PRIVATE KEY-----\n`,
    expires: Date.parse(new X509Certificate(cert).validTo),
  }) as ServingMaterial;
}

function unusedPort() {
  using socket = Deno.listen({ hostname: '::', port: 0 });
  return socket.addr.port;
}

function consumeTls(
  port: number,
  ca: string[],
  options: { hostname?: string; delayed?: boolean } = {},
) {
  const socket = connect({
    host: options.hostname ?? '127.0.0.1',
    port,
    servername: name,
    ca,
  });
  const complete = new Promise<{ serial: string; body: string }>(
    (resolve, reject) => {
      const data: string[] = [];
      let serial = '';
      socket.setEncoding('utf8');
      socket.setTimeout(
        5000,
        () => socket.destroy(new Error('socket fixture timeout')),
      );
      socket.on('error', reject);
      socket.on('data', (part) => data.push(String(part)));
      socket.once('secureConnect', () => {
        serial = socket.getPeerCertificate().serialNumber;
        socket.write(
          options.delayed
            ? `POST /held HTTP/1.1\r\nHost: ${name}\r\nContent-Length: 4\r\nConnection: close\r\n\r\n`
            : `GET / HTTP/1.1\r\nHost: ${name}\r\nConnection: close\r\n\r\n`,
        );
      });
      socket.once(
        'end',
        () => resolve({ serial, body: data.join('').split('\r\n\r\n')[1] }),
      );
    },
  );
  return { socket, complete };
}

Deno.test('managed HTTPS replaces a complete dual-stack port set, rolls back binds, drains old requests and withdraws a genuinely expired leaf', async () => {
  const tls = await facadeTls();
  const active = new AbortController();
  const primary = { hostname: '::', port: unusedPort() };
  const alternate = unusedPort();
  assertEquals(
    managedFacadeBinds(primary, { enabled: false, port: alternate }),
    [primary],
  );
  assertEquals(
    managedFacadeBinds(primary, { enabled: true, port: primary.port }),
    [primary],
  );
  const admitted = Promise.withResolvers<void>();
  const reports: string[] = [];
  const timings: { unavailableMs: number; rebindMs: number }[] = [];
  const owner = new ManagedHttps(
    managedFacadeBinds(primary, { enabled: true, port: alternate }),
    async (req) => {
      if (req.method !== 'POST') return new Response('matrix');
      admitted.resolve();
      const bytes = new TextEncoder().encode('done:' + await req.text());
      return new Response(bytes, {
        headers: { 'content-length': String(bytes.length) },
      });
    },
    1,
    (cause) => reports.push(cause),
    (timing) => timings.push(timing),
  );
  const originalServe = Deno.serve;
  let held: ReturnType<typeof consumeTls> | undefined;
  let sampler: Promise<void> | undefined;
  let sampling = false;
  try {
    const first = await socketFixture(tls);
    const next = await socketFixture(tls, 5);
    const serial = (material: ServingMaterial) =>
      new X509Certificate(material.cert).serialNumber;
    assert(await owner.replace(first, active.signal));
    assertEquals(
      (await consumeTls(primary.port, tls.home.ca).complete).serial,
      serial(first),
    );
    assertEquals(
      (await consumeTls(alternate, tls.home.ca, { hostname: '::1' }).complete)
        .serial,
      serial(first),
    );
    Deno.serve = new Proxy(originalServe, {
      apply(serve, receiver, args) {
        if (args[0]?.port === alternate && args[0]?.cert === next.cert) {
          throw new Deno.errors.AddrInUse();
        }
        return Reflect.apply(serve, receiver, args);
      },
    });
    assertEquals(await owner.replace(next, active.signal), false);
    assertEquals(reports, ['bind']);
    Deno.serve = originalServe;
    for (const port of [primary.port, alternate]) {
      assertEquals(
        (await consumeTls(port, tls.home.ca).complete).serial,
        serial(first),
      );
    }
    held = consumeTls(primary.port, tls.home.ca, { delayed: true });
    await Promise.race([
      admitted.promise,
      held.complete.then(() => {
        throw new Error('old POST was not admitted');
      }),
    ]);
    const replacement = owner.replace(next, active.signal);
    const during = await verifiedResponse(primary.port, tls.home.ca);
    assertEquals(
      during.status,
      503,
      'renewal returns retryable HTTP while admitted upload still owns the socket',
    );
    assertEquals(JSON.parse(during.body).errcode, 'M_UNAVAILABLE');
    let polls = 0;
    let refused = 0;
    let reset = 0;
    let firstRefusal = 0;
    let lastRefusal = 0;
    sampling = true;
    sampler = (async () => {
      while (sampling) {
        try {
          const socket = await Deno.connect({
            hostname: '127.0.0.1',
            port: primary.port,
          });
          socket.close();
        } catch (error) {
          if (error instanceof Deno.errors.ConnectionReset) {
            reset++;
            polls++;
            continue;
          }
          if (!(error instanceof Deno.errors.ConnectionRefused)) throw error;
          lastRefusal = performance.now();
          if (!refused++) firstRefusal = lastRefusal;
        }
        polls++;
      }
    })();
    // Join the sampler below; a failed sample must not reject unobserved
    // while the consumer is still finishing the held request.
    void sampler.catch(() => {});
    held.socket.write('body');
    assertEquals(await held.complete, {
      serial: serial(first),
      body: 'done:body',
    });
    assert(await replacement);
    sampling = false;
    await sampler;
    assertEquals(timings.length, 1);
    assert(timings[0].unavailableMs > 0);
    console.info(
      'rebind measurement',
      JSON.stringify({
        ...timings[0],
        polls,
        refused,
        reset,
        sampledRefusedMs: lastRefusal - firstRefusal,
      }),
    );
    assertEquals(await verifiedResponse(primary.port, tls.home.ca), {
      status: 200,
      body: 'matrix',
    });
    for (const port of [primary.port, alternate]) {
      assertEquals(
        (await consumeTls(port, tls.home.ca).complete).serial,
        serial(next),
      );
    }
    await pause(Math.max(0, next.expires - Date.now()) + 100);
    assertEquals(await owner.replace(next, active.signal), false);
    for (const port of [primary.port, alternate]) {
      await assertRejects(
        () => Deno.connect({ hostname: '127.0.0.1', port }),
        Deno.errors.ConnectionRefused,
      );
    }
    assertEquals(reports, ['bind']);
  } finally {
    sampling = false;
    try {
      await sampler;
    } finally {
      held?.socket.destroy();
      Deno.serve = originalServe;
      try {
        await owner.close();
      } finally {
        await tls.close();
      }
    }
  }
});

Deno.test('managed facade challenge is isolated, retained issuance serves cold and invalid material leaves the previous leaf and link intact', async () => {
  const tls = await facadeTls();
  const matrixPort = unusedPort();
  const challengePort = unusedPort();
  const linkport = unusedPort();
  const port = unusedPort();
  const address = (port: number) => ({
    hostname: '127.0.0.1',
    port,
    transport: 'tcp' as const,
  });
  const homeConfig = { ...config().store, dir: `${tls.dir}/home` };
  const home = await openStore(homeConfig, {
    schemas: { server: serverSchema, tenant: tenantSchema },
  });
  const profile = { name, environment: 'production' } as const;
  const policy = managedTlsPolicy(profile, { issuedRoots: tls.home.ca });
  const url = `https://127.0.0.1:${linkport}`;
  let edge: Awaited<ReturnType<typeof startFacade>> | undefined;
  async function start() {
    const lifetime = new ServerLifetime();
    const edge = await startFacade(lifetime, (error) => {
      throw error;
    }, {
      https: address(matrixPort),
      challenge: address(challengePort),
      apiRoots: tls.home.ca,
      issuedRoots: tls.home.ca,
      directory: 'https://127.0.0.1:1/unused',
    });
    return {
      ...edge,
      close: async () => {
        await edge.admin.shutdown();
        await edge.close();
      },
    };
  }
  async function retainedVersions() {
    const deadline = performance.now() + 5000;
    for (;;) {
      try {
        return await verifiedVersions(matrixPort, tls.home.ca);
      } catch (error) {
        if (
          performance.now() > deadline ||
          (error as { code?: string }).code !== 'ECONNREFUSED'
        ) throw error;
      }
      await pause(10);
    }
  }
  try {
    setConfigForTests({
      server: { role: 'facade', name, port },
      facade: {
        acme: 'production',
        phase: 'f2',
        nodeid: node,
        url,
        linkport,
        linkcert: `${tls.dir}/facade.crt`,
        linkkey: `${tls.dir}/facade.key`,
        linkcacerts: [`${tls.dir}/ca.crt`],
      },
      admin: { socket: `${tls.dir}/edge.sock` },
      federation: { enabled: false },
      media: { root: `${tls.dir}/media` },
    });
    Object.assign(config().store, { dir: `${tls.dir}/edge` });
    edge = await start();
    for (
      const path of [
        '/_matrix/client/versions',
        '/v1/status',
        '/.well-known/acme-challenge/not-held',
      ]
    ) {
      const denied = await fetch(`http://127.0.0.1:${challengePort}${path}`, {
        headers: { host: name },
      });
      assertEquals(denied.status, 404);
      await denied.text();
    }
    await assertRejects(
      () => Deno.connect(address(matrixPort)),
      Deno.errors.ConnectionRefused,
    );
    await edge.runtime.initialize();
    const tenant = await openTenant(home, name, { create: true });
    const db = await home.server();
    const hp = new Pairings(db, tenant.signer(), tenant.publicB64, tls.homePin);
    const grant = await hp.create({
      node,
      url,
      facadePin: tls.facadePin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await (await edge.runtime.pairings()).accept(grant);
    await enrollLink(hp, grant.id, tls.home, grant.secret);
    const client = await openJournalClient(hp, grant.id, tls.home);
    assert(client);
    const hello = await client.hello();
    assertEquals(hello.managedTls, profile);
    const homeTls = await ManagedTls.open({
      ...policy,
      role: 'home',
      storeDir: homeConfig.dir,
      db,
      pairings: hp,
      configuredNodes: [node],
    });
    await homeTls.reconcile(client, profile);
    const authority = await edge.runtime.currentTls();
    assert(authority);
    const { grant: active, custody } = authority;
    const initial = await custody.issuance(active);
    assert(initial);
    const chain = await issueFixture(tls.dir, initial.pkcs8);
    await custody.publish(active, initial, chain);
    assertEquals(await retainedVersions(), 200);
    await edge.close();
    edge = await start();
    // No hello, enrollment retry, or fresh CA response on the cold path.
    assertEquals(await retainedVersions(), 200);
    const retained = await edge.runtime.currentTls();
    assert(retained);
    const next = await retained.custody.issuance(retained.grant);
    assert(next);
    const mismatched = await issueFixture(
      tls.dir,
      Buffer.from(await generateServingKey()).toString('base64'),
    );
    await assertRejects(() =>
      retained.custody.publish(retained.grant, next, mismatched)
    );
    assertEquals(
      (await consumeTls(matrixPort, tls.home.ca).complete).serial,
      new X509Certificate(chain.leaf).serialNumber,
    );
    // A failed serving-material update cannot change the trusted link origin/pin.
    assertEquals((await client.hello()).managedTls, profile);
    const local = await fetch(
      `http://127.0.0.1:${port}/_matrix/client/versions`,
    );
    assertEquals(local.status, 200);
    await local.text();
  } finally {
    await edge?.close();
    await home.close();
    setConfigForTests({});
    await tls.close();
  }
});
