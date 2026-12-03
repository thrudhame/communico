import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { X509Certificate } from 'node:crypto';
import { openJournalClient } from '#engine/facade/client.ts';
import { initializeNode } from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import { enrollLink, linkHandler } from '#engine/facade/link.ts';
import { type Grant, Pairings } from '#engine/facade/pairing.ts';
import {
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LINK_VERSION,
} from '#engine/facade/protocol.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { serverSchema } from '#engine/server/schema.ts';
import type { Database } from '#engine/store/db.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { ManagedTls } from '#engine/tls/custody.ts';
import { lifetime } from '#engine/tls/certificates.ts';
import { generateServingKey, servingKey } from '#engine/tls/files.ts';
import type { Chain, TlsProfile } from '#engine/tls/wire.ts';
import { challengePath, scriptedAcme, sha } from './support/acme-ca.ts';
import { facadeTls } from './support/facade-tls.ts';

const name = 'logical.test';
const nodeId = 'edge_a';
type Ca = Awaited<ReturnType<typeof scriptedAcme>>;
type Authority = { custody: ManagedTls; pairings: Pairings };
type Owner = {
  step(grant: Grant, authority: Authority): Promise<unknown>;
  operatorStatus?(
    grant: Grant,
    pairings: Pairings,
    leaf: { issue: number; expires: number; fallbackRenewal: number } | null,
  ): Promise<{ uncertainOrderRetries?: number }>;
  resume?(): Promise<{ resumed: boolean }>;
  close(): Promise<void>;
  challengePort: number;
};
type OpenOptions = {
  db: Database;
  storeDir: string;
  profile: TlsProfile;
  authority(): Promise<Authority & { grant: Grant }>;
  testing: {
    directory: string;
    apiRoots: string[];
    bind: Deno.NetAddr;
    now(): number;
    random(): number;
  };
};
type Feature = {
  FacadeAcme: { open(options: OpenOptions): Promise<Owner> };
  managedTlsPolicy(profile: TlsProfile, testing: { issuedRoots: string[] }): {
    profile: TlsProfile;
    validate(
      chain: Chain,
      profile: TlsProfile,
      signal?: AbortSignal,
    ): Promise<void>;
  };
};

async function feature(): Promise<Feature | undefined> {
  // RED runs real pairing and asserts the missing consumer outcome, not a
  // missing import. Do not swallow errors loading an implemented module.
  try {
    await Deno.stat(new URL('../api/engine/tls/acme.ts', import.meta.url));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  const module = '../api/engine/tls/acme.ts';
  return await import(module) as Feature;
}

async function withFixture(
  configure: Omit<
    Parameters<typeof scriptedAcme>[0],
    'name' | 'initialKey' | 'probe'
  >,
  work: (fixture: {
    ca: Ca;
    initialKey: string;
    offerCandidate: () => Promise<string>;
    step: () => Promise<unknown>;
    status: () => Promise<{ uncertainOrderRetries?: number } | undefined>;
    resume: () => Promise<{ resumed: boolean } | undefined>;
    installed: () => Promise<Chain | undefined>;
    restart: (environment?: TlsProfile['environment']) => Promise<void>;
    now: number;
    port: number;
  }) => Promise<void>,
  probe?: (port: number, authorization: string) => Promise<void>,
) {
  const acme = await feature();
  const tls = await facadeTls();
  const open = (side: string) =>
    openStore({
      dir: `${tls.dir}/${side}`,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  let home: Awaited<ReturnType<typeof open>> | undefined;
  let facade: Awaited<ReturnType<typeof open>> | undefined;
  let ca: Ca | undefined;
  let daemon: Owner | undefined;
  let now = Math.floor(Date.now() / 1000) * 1000;
  try {
    home = await open('home');
    const tenant = await openTenant(home, name, { create: true });
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      tls.homePin,
    );
    facade = await open('facade');
    const db = await facade.server();
    const node = await initializeNode(db, name, nodeId);
    let fp = new Pairings(
      db,
      node.signer(),
      node.publicKey,
      tls.facadePin,
      node,
    );
    const profile = { name, environment: 'production' } as TlsProfile;
    const unexpected = () =>
      Promise.reject(new Error('no certificate expected in initial exchange'));
    let custody = await ManagedTls.open({
      role: 'facade',
      db,
      storeDir: `${tls.dir}/facade`,
      pairings: fp,
      profile,
      validate: unexpected,
    });
    const homeOwner = await ManagedTls.open({
      role: 'home',
      db: await home.server(),
      storeDir: `${tls.dir}/home`,
      pairings: hp,
      profile,
      configuredNodes: [nodeId],
      validate: unexpected,
    });
    const handle = linkHandler({
      server: name,
      node: nodeId,
      incarnation: node.incarnation,
      pairings: () => Promise.resolve(fp),
      journal: new Journal(db, LINK_SUPPORTED),
      limits: { maxItems: 100, maxBytes: 10000 },
      managedTlsProfile: profile,
      managedTls: () => Promise.resolve(custody),
    });
    const listener = await startLinkTransport({
      hostname: '127.0.0.1',
      port: 0,
      tls: tls.facade,
      authorize: (pin) => fp.allowsHome(pin),
      handle,
    });
    try {
      const bundle = await hp.create({
        node: nodeId,
        url: listener.url,
        facadePin: tls.facadePin,
        expires: Date.now() + 60000,
        required: [...LINK_CAPABILITIES],
      });
      await fp.accept(bundle);
      await enrollLink(hp, bundle.id, tls.home, bundle.secret);
      const client = await openJournalClient(hp, bundle.id, tls.home);
      assert(client);
      const hello = await client.hello();
      assertEquals(hello.managedTls, profile);
      await homeOwner.reconcile(client, profile);
    } finally {
      await listener.close();
    }
    await home.close();
    home = undefined;
    const grant = await fp.active();
    const imported = await custody.issuance(grant);
    assert(imported, 'home serving key present before link cut');
    const candidateBytes = await generateServingKey();
    const candidate = servingKey(candidateBytes);
    const activeCa = ca = await scriptedAcme({
      ...configure,
      name,
      initialKey: imported.key.keyId,
      candidateKey: candidate.keyId,
      probe: (auth) =>
        probe?.(daemon!.challengePort, auth) ?? Promise.resolve(),
    });
    const reopen = async (environment = profile.environment) => {
      const current = await facade!.server();
      const identity = await initializeNode(current, name, nodeId);
      fp = new Pairings(
        current,
        identity.signer(),
        identity.publicKey,
        tls.facadePin,
        identity,
      );
      const selected = { name, environment };
      custody = await ManagedTls.open({
        role: 'facade',
        db: current,
        storeDir: `${tls.dir}/facade`,
        pairings: fp,
        ...(acme?.managedTlsPolicy(selected, {
          issuedRoots: [activeCa.issuedRoot],
        }) ?? {
          profile: selected,
          validate: unexpected,
        }),
      });
      if (environment !== profile.environment) {
        const { tlsBinding } = await import('#engine/tls/custody.ts');
        const binding = tlsBinding(grant);
        await custody.exchange(grant, {
          protocol: LINK_VERSION,
          server: name,
          required: [...LINK_CAPABILITIES, { type: 'managed-tls', version: 1 }],
          source: 'home',
          incarnation: binding.incarnation,
          pairing: grant.body.transcript.body.context.id,
          binding,
          profile: selected,
          offer: {
            ...imported.key,
            generation: imported.key.generation + 1,
            pkcs8: imported.pkcs8,
          },
        });
      }
      daemon = await acme?.FacadeAcme.open({
        db: current,
        storeDir: `${tls.dir}/facade`,
        profile: custody.profile,
        authority: () => Promise.resolve({ grant, custody, pairings: fp }),
        testing: {
          directory: activeCa.directory,
          apiRoots: activeCa.apiRoots,
          bind: { transport: 'tcp', hostname: '127.0.0.1', port: 0 },
          now: () => now,
          random: () => 0.5,
        },
      });
    };
    await reopen();
    await work({
      ca: activeCa,
      initialKey: imported.key.keyId,
      offerCandidate: async () => {
        const { tlsBinding } = await import('#engine/tls/custody.ts');
        const binding = tlsBinding(grant);
        await custody.exchange(grant, {
          protocol: LINK_VERSION,
          server: name,
          required: [...LINK_CAPABILITIES, { type: 'managed-tls', version: 1 }],
          source: 'home',
          incarnation: binding.incarnation,
          pairing: grant.body.transcript.body.context.id,
          binding,
          profile: custody.profile,
          offer: {
            ...candidate,
            generation: imported.key.generation + 1,
            pkcs8: Buffer.from(candidateBytes).toString('base64'),
          },
        });
        return candidate.keyId;
      },
      step: () =>
        daemon
          ? daemon.step(grant, { custody, pairings: fp })
          : activeCa.faults.rate
          ? activeCa.legacyOrder()
          : Promise.resolve(),
      status: () =>
        daemon?.operatorStatus?.(grant, fp, null) ?? Promise.resolve(undefined),
      resume: () => daemon?.resume?.() ?? Promise.resolve(undefined),
      installed: () =>
        (custody as ManagedTls & {
          installed?(
            grant: Grant,
          ): Promise<Chain | undefined>;
        }).installed?.(grant) ?? Promise.resolve(undefined),
      restart: async (environment) => {
        await daemon?.close();
        daemon = undefined;
        await facade!.close();
        facade = await open('facade');
        await reopen(environment);
      },
      get now() {
        return now;
      },
      set now(value) {
        now = value;
      },
      get port() {
        return daemon!.challengePort;
      },
    });
  } finally {
    try {
      await daemon?.close();
      await ca?.close();
    } finally {
      await facade?.close();
      await home?.close();
      await tls.close();
    }
  }
}

// Plain socket so an HTTP client cannot normalize the raw request target.
async function challenge(
  port: number,
  path: string,
  host = name,
  method = 'GET',
) {
  const conn = await Deno.connect({ hostname: '127.0.0.1', port });
  try {
    const request = new TextEncoder().encode(
      `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
    );
    for (let sent = 0; sent < request.length;) {
      sent += await conn.write(request.subarray(sent));
    }
    const chunks: Uint8Array[] = [];
    for (;;) {
      const bytes = new Uint8Array(1024);
      const size = await conn.read(bytes);
      if (size === null) break;
      chunks.push(bytes.subarray(0, size));
    }
    return Buffer.concat(chunks).toString();
  } finally {
    conn.close();
  }
}

function assertServingKey(chain: Chain, key: string) {
  const leaf = new X509Certificate(chain.leaf);
  assertEquals(leaf.subjectAltName, `DNS:${name}`);
  assertEquals(
    sha(leaf.publicKey.export({ type: 'spki', format: 'der' })),
    key,
  );
  assert(
    Date.parse(leaf.validFrom) <= Date.now() &&
      Date.parse(leaf.validTo) > Date.now(),
  );
  return leaf;
}

Deno.test('facade installs and renews the supplied key with home offline across restart', async () => {
  const minute = 60000;
  let start = 0;
  await withFixture({
    ari: true,
    windows: () => ({
      start: new Date(start).toISOString(),
      end: new Date(start + 2 * minute).toISOString(),
    }),
  }, async (f) => {
    const first = f.now;
    start = first + 60 * minute;
    f.ca.faults.badNonce = true;
    f.ca.faults.loseOrder = true;
    f.ca.faults.poll = '60';
    f.ca.faults.download = '30';
    // Allow either work-to-quiescence or a few explicit scheduled transitions.
    for (let i = 0; i < 8 && f.ca.faults.poll; i++) {
      await f.step();
      if (f.ca.faults.poll) f.now += 1000;
    }
    const polls = f.ca.polls.authorization;
    await f.restart();
    await f.step();
    assertEquals(f.ca.polls.authorization, polls, 'poll delay is durable');
    f.now += minute;
    for (let i = 0; i < 8 && f.ca.faults.download; i++) {
      await f.step();
      if (f.ca.faults.download) f.now += 1000;
    }
    const downloads = f.ca.polls.download;
    await f.restart();
    await f.step();
    assertEquals(f.ca.polls.download, downloads, 'download delay is durable');
    f.now += minute;
    for (let i = 0; i < 4 && !await f.installed(); i++) await f.step();
    const installed = await f.installed();
    assert(
      installed,
      'offline facade must install the CA-issued chain for the imported key',
    );
    const leaf = assertServingKey(installed, f.initialKey);
    assert(leaf.verify(new X509Certificate(f.ca.issuedRoot).publicKey));
    assertEquals(
      f.ca.orders.length,
      1,
      'resume the same order after ambiguous creation and restart',
    );
    assert(f.ca.stats().recovered >= 1);
    assertEquals(f.ca.stats().validations, 1);
    assertEquals(
      f.ca.stats().nonceHeads,
      1,
      'badNonce must reuse the response nonce',
    );
    assert((await challenge(f.port, challengePath)).startsWith('HTTP/1.1 404'));

    await f.step();
    assert(f.ca.polls.ari > 0);
    const predecessor = f.ca.ariId;
    const ariPolls = f.ca.polls.ari;
    await f.restart();
    await f.step();
    assertEquals(f.ca.polls.ari, ariPolls, 'ARI poll clock survives restart');
    f.now = start + minute - 1;
    await f.step();
    assertEquals(
      f.ca.orders.length,
      1,
      'renewal has not reached the chosen time',
    );
    f.now++;
    for (
      let i = 0;
      i < 8 && (await f.installed())?.leaf === installed.leaf;
      i++
    ) {
      await f.step();
      f.now += 1000;
    }
    const renewed = await f.installed();
    assert(renewed);
    assertNotEquals(
      assertServingKey(renewed, f.initialKey).fingerprint256,
      leaf.fingerprint256,
    );
    assertEquals(f.ca.orders.length, 2);
    assertEquals(f.ca.orders[1].replaces, predecessor);
    assertEquals(f.ca.orders[1].account, f.ca.orders[0].account);
    assertEquals(
      f.ca.stats().validations,
      1,
      'already-valid authorization is reused',
    );
  }, async (port, auth) => {
    for (let i = 0; i < 2; i++) {
      const response = await challenge(port, challengePath);
      assert(response.startsWith('HTTP/1.1 200'));
      assert(
        response.toLowerCase().includes(
          'content-type: application/octet-stream',
        ),
      );
      assertEquals(response.split('\r\n\r\n')[1], auth);
    }
    for (
      const [path, host, method] of [
        [challengePath, 'wrong.test'],
        [challengePath, name, 'HEAD'],
        [challengePath + '?'],
        [challengePath + '/'],
        [challengePath + 'B'],
        [challengePath.replace('/A_', '/%41_')],
        [challengePath.replace('/A_', '/%2e%2e/acme-challenge/A_')],
        ['/_matrix/client/versions'],
        ['/.well-known/matrix/server'],
      ]
    ) {
      assert(
        (await challenge(port, path, host, method)).startsWith('HTTP/1.1 404'),
      );
    }
  });
});

for (
  const scenario of ['seconds', 'date', 'invalid', 'missing', 'pause'] as const
) {
  Deno.test(`throttled restart blocks an early new order (${scenario})`, async () => {
    await withFixture({}, async (f) => {
      const start = f.now;
      const delays = scenario === 'invalid' || scenario === 'missing'
        ? [60000, 600000, 6000000, 86400000]
        : [93000];
      f.ca.faults.rate = {
        type: scenario === 'pause' ? 'userActionRequired' : 'rateLimited',
        status: scenario === 'date' ? 503 : scenario === 'pause' ? 403 : 429,
        retry: scenario === 'seconds'
          ? '93'
          : scenario === 'date'
          ? new Date(start + delays[0]).toUTCString()
          : scenario === 'invalid'
          ? '1e9'
          : undefined,
      };
      await f.step();
      assertEquals(f.ca.stats().attempts, 1);
      await f.restart();
      if (scenario === 'pause') {
        f.now += 90 * 86400000;
        await f.step();
        assertEquals(
          f.ca.stats().attempts,
          1,
          'CA action pause must not reset on restart',
        );
        return;
      }
      for (const [i, delay] of delays.entries()) {
        f.now += delay - 1;
        await f.step();
        assertEquals(
          f.ca.stats().attempts,
          i + 1,
          'restarted facade issued before its durable CA delay',
        );
        f.now++;
        await f.step();
        assertEquals(
          f.ca.stats().attempts,
          i + 2,
          'dispatch resumes at the deadline',
        );
      }
    });
  });
}

Deno.test('fallback uses actual short lifetime and staging has an independent account', async () => {
  await withFixture({}, async (f) => {
    for (let i = 0; i < 8 && !await f.installed(); i++) {
      await f.step();
      f.now += 1000;
    }
    const installed = await f.installed();
    assert(installed);
    const leaf = assertServingKey(installed, f.initialKey);
    const due = (Date.parse(leaf.validFrom) + Date.parse(leaf.validTo)) / 2;
    f.now = due - 1;
    await f.restart();
    await f.step();
    assertEquals(f.ca.orders.length, 1);
    f.now++;
    for (
      let i = 0;
      i < 8 && (await f.installed())?.leaf === installed.leaf;
      i++
    ) {
      await f.step();
      f.now += 1000;
    }
    assertNotEquals((await f.installed())?.leaf, installed.leaf);
    assertEquals(f.ca.orders.length, 2);
    assertEquals(f.ca.orders[1].replaces, undefined);
    await f.restart('staging');
    for (let i = 0; i < 8 && !await f.installed(); i++) {
      await f.step();
      f.now += 1000;
    }
    assert(await f.installed());
    assertEquals(f.ca.accounts.size, 2);
    assertEquals(f.ca.orders.length, 3);
    assertNotEquals(f.ca.orders[0].account, f.ca.orders[2].account);
  });
});

for (const explicit of [false, true]) {
  Deno.test(`renewal retries a lost order with the same key (${explicit ? 'Retry-After' : 'certificate window'})`, async () => {
    await withFixture({}, async (f) => {
      f.ca.faults.omitOrders = true;
      for (let i = 0; i < 8 && !await f.installed(); i++) {
        await f.step();
        f.now += 1000;
      }
      const before = await f.installed();
      assert(before);
      const leaf = assertServingKey(before, f.initialKey);
      const expires = Date.parse(leaf.validTo);
      const due = (Date.parse(leaf.validFrom) + expires) / 2;
      f.now = due;
      if (explicit) f.ca.faults.loseOrderRetry = '93';
      else f.ca.faults.loseOrder = true;
      await f.step();
      assertEquals(f.ca.orders.length, 2, 'the CA created the lost order');
      const retry = explicit ? due + 93000 : Math.floor((due + expires) / 2);
      await f.restart();
      f.now = retry - 1;
      await f.step();
      assertEquals(f.ca.orders.length, 2, 'no early duplicate order');
      f.now++;
      await f.step();
      assertEquals(
        f.ca.orders.length,
        3,
        'renewal resumes without order listing',
      );
      assertEquals(f.ca.orders[2].account, f.ca.orders[1].account);
      for (
        let i = 0;
        i < 8 && (await f.installed())?.leaf === before.leaf;
        i++
      ) {
        f.now += 1000;
        await f.step();
      }
      const after = await f.installed();
      assert(after);
      assertNotEquals(after.leaf, before.leaf);
      assertServingKey(after, f.initialKey);
      await f.restart();
      assertEquals((await f.status())?.uncertainOrderRetries, 1);
    });
  });
}

Deno.test('explicit ACME resume keeps the account and can pause again', async () => {
  await withFixture({}, async (f) => {
    f.ca.faults.rate = { type: 'userActionRequired', status: 403 };
    await f.step();
    await f.restart();
    const account = [...f.ca.accounts.keys()][0];
    assert(account);
    assertEquals(await f.resume(), { resumed: true });
    await f.step();
    assertEquals(f.ca.stats().attempts, 2);
    await f.restart();
    await f.step();
    assertEquals(f.ca.stats().attempts, 2, 'the CA paused the account again');
    delete f.ca.faults.rate;
    assertEquals(await f.resume(), { resumed: true });
    assertEquals(await f.resume(), { resumed: false });
    for (let i = 0; i < 8 && !await f.installed(); i++) {
      await f.step();
      f.now += 1000;
    }
    assert(await f.installed());
    assertEquals([...f.ca.accounts.keys()], [account]);
    assertEquals(f.ca.orders[0].account, account);
  });
});

for (
  const [field, fault] of [
    ['invalidOrder', 'dns'],
    ['invalidOrder', 'connection'],
    ['invalidAuthorization', 'dns'],
    ['invalidAuthorization', 'connection'],
  ] as const
) {
  Deno.test(`renewal restarts an invalid ${fault} order after durable backoff (${field})`, async () => {
    await withFixture({}, async (f) => {
      for (let i = 0; i < 8 && !await f.installed(); i++) {
        await f.step();
        f.now += 1000;
      }
      const before = await f.installed();
      assert(before);
      const leaf = assertServingKey(before, f.initialKey);
      f.now = (Date.parse(leaf.validFrom) + Date.parse(leaf.validTo)) / 2;
      f.ca.faults[field] = fault;
      await f.step();
      assertEquals(f.ca.orders.length, 2);
      delete f.ca.faults[field];
      await f.restart();
      f.now += 59999;
      await f.step();
      assertEquals(f.ca.orders.length, 2);
      f.now++;
      await f.step();
      assertEquals(f.ca.orders.length, 3, `${fault} must not pause renewal`);
      for (
        let i = 0;
        i < 8 && (await f.installed())?.leaf === before.leaf;
        i++
      ) {
        f.now += 1000;
        await f.step();
      }
      const renewed = await f.installed();
      assert(renewed, 'renewed chain is installed');
      assertNotEquals(renewed.leaf, before.leaf);
      assertServingKey(renewed, f.initialKey);
    });
  });
}

Deno.test('terminal renewal retires its URL before a failed authorization lookup', async () => {
  await withFixture({}, async (f) => {
    for (let i = 0; i < 8 && !await f.installed(); i++) {
      await f.step();
      f.now += 1000;
    }
    const before = await f.installed();
    assert(before);
    const leaf = assertServingKey(before, f.initialKey);
    f.now = (Date.parse(leaf.validFrom) + Date.parse(leaf.validTo)) / 2;
    f.ca.faults.invalidAuthorization = 'dns';
    f.ca.faults.failInvalidAuthorization = '37';
    await f.step();
    assertEquals(f.ca.orders.length, 2);
    assertEquals(f.ca.faults.failInvalidAuthorization, undefined);
    delete f.ca.faults.invalidAuthorization;
    await f.restart();
    f.now += 36999;
    await f.step();
    assertEquals(f.ca.orders.length, 2, 'honor authorization Retry-After');
    const polls = f.ca.polls.order;
    f.now++;
    await f.step();
    assertEquals(f.ca.orders.length, 3, 'do not poll the removed order');
    assertEquals(f.ca.polls.order, polls + 1, 'only poll the new order');
    for (let i = 0; i < 8 && (await f.installed())?.leaf === before.leaf; i++) {
      f.now += 1000;
      await f.step();
    }
    const renewed = await f.installed();
    assert(renewed);
    assertNotEquals(renewed.leaf, before.leaf);
    assertServingKey(renewed, f.initialKey);
    assertEquals(f.ca.orders[2].account, f.ca.orders[1].account);
  });
});

for (const ari of [false, true]) {
  Deno.test(`renewal honors short intermediate lifetime (${ari ? 'ARI' : 'fallback'})`, async () => {
    let until = 0;
    await withFixture({
      ari,
      shortIntermediate: true,
      windows: () => ({
        start: new Date(until + 1000).toISOString(),
        end: new Date(until + 60000).toISOString(),
      }),
    }, async (f) => {
      for (let i = 0; i < 8 && !await f.installed(); i++) {
        await f.step();
        f.now += 1000;
      }
      const before = await f.installed();
      assert(before);
      const leaf = assertServingKey(before, f.initialKey);
      const intermediate = new X509Certificate(before.intermediates[0]);
      until = Date.parse(intermediate.validTo);
      const start = Math.max(
        Date.parse(intermediate.validFrom),
        Date.parse(leaf.validFrom),
      );
      assert(until < Date.parse(leaf.validTo));
      f.now = (start + until) / 2;
      await f.step();
      assertEquals(
        f.ca.orders.length,
        2,
        'renew before the intermediate expires',
      );
    });
  });
}

Deno.test('detailed OpenSSL AKI retains ARI', async () => {
  await withFixture({
    ari: true,
    detailedAki: true,
    windows: () => ({
      start: new Date(Date.now() + 60000).toISOString(),
      end: new Date(Date.now() + 120000).toISOString(),
    }),
  }, async (f) => {
    for (let i = 0; i < 8 && !await f.installed(); i++) {
      await f.step();
      f.now += 1000;
    }
    assert(await f.installed());
    await f.step();
    assert(f.ca.polls.ari > 0, 'must request ARI for the issued certificate');
  });
});

Deno.test('a definitively missing saved order renews the serving key after reopen', async () => {
  await withFixture({}, async (f) => {
    for (let i = 0; i < 8 && !await f.installed(); i++) {
      await f.step();
      f.now += 1000;
    }
    const before = await f.installed();
    assert(before);
    f.now = lifetime(before).fallback;
    f.ca.faults.orderPoll = { id: 1, status: 503, retry: '10' };
    await f.step();
    assertEquals(f.ca.orders.length, 2);

    f.now += 10_000;
    await f.restart();
    // A failing nonce fetch is not evidence about the saved order.
    f.ca.faults.nonceMissing = true;
    await f.step();
    delete f.ca.faults.nonceMissing;
    f.now += 60_000;
    const polls = f.ca.polls.order;
    f.ca.faults.orderPoll = { id: 1, status: 404, retry: '93' };
    await f.step();
    assertEquals(f.ca.polls.order, polls + 1, 'still polls the saved order');
    await f.restart();
    f.now += 92_999;
    await f.step();
    assertEquals(f.ca.orders.length, 2, 'cannot rush the CA retry hint');
    assertEquals(f.ca.polls.order, polls + 1);
    f.now++;
    for (let i = 0; i < 8 && (await f.installed())?.leaf === before.leaf; i++) {
      await f.step();
      f.now += 1000;
    }
    const renewed = await f.installed();
    assert(renewed);
    assertNotEquals(renewed.leaf, before.leaf);
    assertServingKey(renewed, f.initialKey);
    assertEquals(f.ca.orders.length, 3);
  });
});

Deno.test('a headerless ARI 503 cannot block lifetime renewal', async () => {
  await withFixture({ ari: true }, async (f) => {
    for (let i = 0; i < 8 && !await f.installed(); i++) {
      await f.step();
      f.now += 1000;
    }
    const before = await f.installed();
    assert(before);
    const { fallback, expires } = lifetime(before);
    f.ca.faults.ariUnavailable = true;
    f.now = fallback - 1000;
    await f.step();
    assertEquals(f.ca.polls.ari, 1);
    assertEquals(f.ca.orders.length, 1);
    await f.restart();
    f.now = fallback;
    for (let i = 0; i < 8 && (await f.installed())?.leaf === before.leaf; i++) {
      await f.step();
      f.now += 1000;
    }
    const renewed = await f.installed();
    assert(renewed);
    assertNotEquals(renewed.leaf, before.leaf);
    assertServingKey(renewed, f.initialKey);
    assertEquals(f.ca.orders.length, 2);
    assert(f.now < expires);
  });
});

Deno.test('resume discards a known invalid action-required order', async () => {
  await withFixture({}, async (f) => {
    f.ca.faults.invalidOrder = 'userActionRequired';
    await f.step();
    assertEquals(f.ca.orders.length, 1);
    delete f.ca.faults.invalidOrder;
    await f.restart();
    assertEquals(await f.resume(), { resumed: true });
    for (let i = 0; i < 8 && !await f.installed(); i++) {
      await f.step();
      f.now += 1000;
    }
    const installed = await f.installed();
    assert(installed, 'resume uses a new order when the old one was invalid');
    assertServingKey(installed, f.initialKey);
    assertEquals(f.ca.orders.length, 2);
    assertEquals(f.ca.orders[1].account, f.ca.orders[0].account);
  });
});

for (const delayed of [false, true]) {
  Deno.test(`unresolved rotation cannot delay serving-key renewal (${delayed ? 'CA delay' : 'local delay'})`, async () => {
    let windowStart = 0;
    let windowEnd = 0;
    await withFixture({
      ari: true,
      windows: () => ({
        start: new Date(windowStart).toISOString(),
        end: new Date(windowEnd).toISOString(),
      }),
    }, async (f) => {
      f.ca.faults.omitOrders = true;
      for (let i = 0; i < 8 && !await f.installed(); i++) {
        await f.step();
        f.now += 1000;
      }
      const first = await f.installed();
      assert(first);
      const serving = assertServingKey(first, f.initialKey);
      const candidateKey = await f.offerCandidate();
      const start = f.now;
      windowStart = start + 60000;
      windowEnd = start + 180000;
      const due = start + 120000;
      if (delayed) f.ca.faults.loseOrderRetry = '130';
      else f.ca.faults.loseOrder = true;
      // First wait for the ARI window to be learned, then create the candidate
      // close enough to the due point for its local retry to straddle it.
      f.now = start + 90000;
      await f.step();
      assertEquals(f.ca.orders.length, 2);
      assertServingKey((await f.installed())!, f.initialKey);
      await f.restart();
      f.now = due;
      await f.step();
      if (delayed) {
        assertEquals(
          f.ca.orders.length,
          2,
          'active Retry-After gates every order',
        );
        f.now = start + 220000;
        await f.step();
      }
      assertEquals(
        f.ca.orders.length,
        3,
        'serving renewal starts ahead of candidate recovery',
      );
      for (
        let i = 0;
        i < 8 && (await f.installed())?.leaf === first.leaf;
        i++
      ) {
        f.now += 1000;
        await f.step();
      }
      const renewed = await f.installed();
      assert(renewed);
      assertNotEquals(
        assertServingKey(renewed, f.initialKey).fingerprint256,
        serving.fingerprint256,
      );
      windowStart = f.now + 600000;
      windowEnd = f.now + 1200000;
      await f.restart();
      f.now = Math.max(f.now, start + (delayed ? 220000 : 135000));
      for (
        let i = 0;
        i < 8 && (await f.installed())?.leaf === renewed.leaf;
        i++
      ) {
        await f.step();
        f.now += 1000;
      }
      const rotated = await f.installed();
      assert(rotated);
      assertServingKey(rotated, candidateKey);
      assertEquals(f.ca.orders.length, 4);
      assertEquals((await f.status())?.uncertainOrderRetries, 1);
    });
  });
}

for (const crossing of ['fresh list', 'retry list', 'retry nonce'] as const) {
  Deno.test(`candidate yields if CA preparation crosses serving renewal (${crossing})`, async () => {
    let start = 0;
    await withFixture({
      ari: true,
      windows: () => ({
        start: new Date(start + 60000).toISOString(),
        end: new Date(start + 180000).toISOString(),
      }),
    }, async (f) => {
      for (let i = 0; i < 8 && !await f.installed(); i++) {
        await f.step();
        f.now += 1000;
      }
      const first = await f.installed();
      assert(first);
      assertServingKey(first, f.initialKey);
      const candidateKey = await f.offerCandidate();
      start = f.now;
      f.now = start + 90000;
      if (crossing !== 'fresh list') {
        f.ca.faults.loseOrderRetry = '1';
        f.ca.faults.invalidOrder = 'dns'; // Recovery cannot adopt this order.
        await f.step();
        assertEquals(f.ca.orders.length, 2);
        delete f.ca.faults.invalidOrder;
        f.now += 1000;
      }
      const before = f.ca.stats().attempts;
      const due = start + 120000;
      const crossDeadline = () => {
        f.now = due;
        delete f.ca.faults.onOrderList;
        delete f.ca.faults.onNonceHead;
        delete f.ca.faults.omitListNonce;
      };
      if (crossing === 'retry nonce') {
        let listed = 0;
        f.ca.faults.onOrderList = () => {
          // Let recovery finish. Require a new nonce only after the next
          // listing, so the deadline passes after the retry was persisted.
          if (++listed === 2) {
            f.ca.faults.omitListNonce = true;
            f.ca.faults.onNonceHead = crossDeadline;
          }
        };
      } else f.ca.faults.onOrderList = crossDeadline;
      await f.step();
      assertEquals(f.now, due);
      assertEquals(f.ca.stats().attempts, before, 'no candidate POST at due');
      await f.restart();
      await f.step();
      assertEquals(f.ca.stats().attempts, before + 1);
      assert(f.ca.orders[before].replaces, 'serving renewal dispatches first');
      assertEquals((await f.status())?.uncertainOrderRetries, 0);
      for (
        let i = 0;
        i < 8 && (await f.installed())?.leaf === first.leaf;
        i++
      ) {
        f.now += 1000;
        await f.step();
      }
      const renewed = await f.installed();
      assert(renewed);
      assertNotEquals(renewed.leaf, first.leaf);
      assertServingKey(renewed, f.initialKey);
      start = f.now;
      for (
        let i = 0;
        i < 8 && (await f.installed())?.leaf === renewed.leaf;
        i++
      ) {
        await f.step();
        f.now += 1000;
      }
      const rotated = await f.installed();
      assert(rotated);
      assertServingKey(rotated, candidateKey);
    });
  });
}

for (const fault of ['process', 'temporary files']) {
  Deno.test(`verifier ${fault} failure retries the same staged chain`, async () => {
    await withFixture({}, async (f) => {
      const dir = await Deno.makeTempDir({ prefix: 'verify-failure-' });
      const path = Deno.env.get('PATH') ?? '';
      const binary = `${dir}/openssl`;
      const original = Deno.writeTextFile;
      try {
        await Deno.writeTextFile(
          binary,
          '#!/bin/sh\nif [ "$1" = verify ]; then kill -TERM "$$"; fi\nPATH="$FIXTURE_OPENSSL_PATH" exec openssl "$@"\n',
          { mode: 0o700 },
        );
        if (fault === 'process') {
          Deno.env.set('PATH', `${dir}:${path}`);
          Deno.env.set('FIXTURE_OPENSSL_PATH', path);
        } else {
          Deno.writeTextFile = (file, text, options) =>
            typeof file === 'string' && file.includes('/tls-verify-') &&
              file.endsWith('/leaf.pem')
              ? Promise.reject(new Deno.errors.WriteZero('fixture disk full'))
              : original(file, text, options);
        }
        for (let i = 0; i < 8 && f.ca.polls.download === 0; i++) {
          await f.step();
          f.now += 1000;
        }
        assertEquals(f.ca.polls.download, 1);
        assertEquals(await f.installed(), undefined);
      } finally {
        Deno.writeTextFile = original;
        Deno.env.set('PATH', path);
        Deno.env.delete('FIXTURE_OPENSSL_PATH');
        await Deno.remove(dir, { recursive: true });
      }
      await f.restart();
      f.now += 60000;
      await f.step();
      assert(
        await f.installed(),
        'successful verifier retry installs the staged chain',
      );
      assertEquals(f.ca.orders.length, 1);
      assertEquals(f.ca.polls.download, 1);
    });
  });
}

for (const chain of ['malformed', 'untrusted'] as const) {
  Deno.test(`valid ACME order with ${chain} chain cannot publish`, async () => {
    await withFixture({}, async (f) => {
      f.ca.faults.badChain = chain;
      for (let i = 0; i < 8 && f.ca.polls.download === 0; i++) {
        await f.step();
        f.now += 1000;
      }
      assertEquals(f.ca.polls.download, 1);
      assertEquals(await f.installed(), undefined);
      await f.restart();
      await f.step();
      assertEquals(await f.installed(), undefined);
      assertEquals(f.ca.orders.length, 1);
    });
  });
}
