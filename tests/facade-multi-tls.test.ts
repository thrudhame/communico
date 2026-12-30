import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from '@std/assert';
import { request } from 'node:https';
import { Buffer } from 'node:buffer';
import { X509Certificate } from 'node:crypto';
import { tlsOperations } from '#root/api/admin/facade-tls.ts';
import { ManagedHttps } from '#root/api/managed-https.ts';
import { followManagedMaterial } from '#root/api/managed-serving.ts';
import { openJournalClient } from '#engine/facade/client.ts';
import { initializeNode } from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import { enrollLink, linkHandler } from '#engine/facade/link.ts';
import { type Grant, Pairings } from '#engine/facade/pairing.ts';
import { LINK_CAPABILITIES, LINK_SUPPORTED } from '#engine/facade/protocol.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { FacadeAcme, HomeAcme } from '#engine/tls/acme.ts';
import {
  csrFor,
  lifetime,
  managedTlsPolicy,
} from '#engine/tls/certificates.ts';
import { ManagedTls } from '#engine/tls/custody.ts';
import type { Chain, TlsProfile } from '#engine/tls/wire.ts';
import { DiagnosticCommand } from './helpers/child-diagnostics.ts';
import { pause } from './helpers/server-process.ts';
import { challengePath, scriptedAcme, token } from './support/acme-ca.ts';
import { facadeTls } from './support/facade-tls.ts';

const name = 'logical.test';
const profile: TlsProfile = { name, environment: 'production' };
const nodes = ['edge_a', 'edge_b', 'edge_c'];

function unusedPort() {
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  listener.close();
  return port;
}

function verifiedResponse(port: number, ca: string[]) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      servername: name,
      port,
      ca,
      agent: false,
      signal: AbortSignal.timeout(3000),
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

async function challenge(port: number) {
  const conn = await Deno.connect({ hostname: '127.0.0.1', port });
  try {
    const request = new TextEncoder().encode(
      `GET ${challengePath} HTTP/1.1\r\nHost: ${name}\r\nConnection: close\r\n\r\n`,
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
    const [head, body] = Buffer.concat(chunks).toString().split('\r\n\r\n', 2);
    const [statusLine, ...lines] = head.split('\r\n');
    const headers = Object.fromEntries(lines.map((line) => {
      const at = line.indexOf(':');
      return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
    }));
    return {
      status: Number(statusLine.split(' ')[1]),
      body,
      type: headers['content-type'] ?? null,
      cache: headers['cache-control'] ?? null,
    };
  } finally {
    conn.close();
  }
}

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean) {
  const deadline = Date.now() + 10000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() >= deadline) throw new Error('multi-facade fixture timeout');
    await pause(25);
  }
}

async function custodyFixture() {
  const tls = await facadeTls();
  const open = (side: string) =>
    openStore({
      dir: `${tls.dir}/${side}`,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  const homeStore = await open('home-regression');
  const facadeStores: Awaited<ReturnType<typeof openStore>>[] = [];
  const listeners: Awaited<ReturnType<typeof startLinkTransport>>[] = [];
  try {
    const tenant = await openTenant(homeStore, name, { create: true });
    const hp = new Pairings(
      await homeStore.server(),
      tenant.signer(),
      tenant.publicB64,
      tls.homePin,
    );
    const policy = managedTlsPolicy(profile, { issuedRoots: tls.home.ca });
    const homeFor = async (configuredNodes: readonly string[]) =>
      await ManagedTls.open({
        ...policy,
        role: 'home',
        db: await homeStore.server(),
        storeDir: `${tls.dir}/home-regression`,
        pairings: hp,
        configuredNodes,
      });
    const home = await homeFor(nodes.slice(0, 2));
    const pairFacade = async (node: string) => {
      const side = `facade-regression${node === nodes[0] ? '' : `-${node}`}`;
      const facadeStore = await open(side);
      facadeStores.push(facadeStore);
      const db = await facadeStore.server();
      const identity = await initializeNode(db, name, node);
      const fp = new Pairings(
        db,
        identity.signer(),
        identity.publicKey,
        tls.facadePin,
        identity,
      );
      const facade = await ManagedTls.open({
        ...policy,
        role: 'facade',
        db,
        storeDir: `${tls.dir}/${side}`,
        pairings: fp,
      });
      const listener = await startLinkTransport({
        hostname: '127.0.0.1',
        port: 0,
        tls: tls.facade,
        authorize: (pin) => fp.allowsHome(pin),
        handle: linkHandler({
          server: name,
          node,
          incarnation: identity.incarnation,
          pairings: () => Promise.resolve(fp),
          journal: new Journal(db, LINK_SUPPORTED),
          limits: { maxItems: 100, maxBytes: 10000 },
          managedTlsProfile: profile,
          managedTls: () => Promise.resolve(facade),
        }),
      });
      listeners.push(listener);
      const bundle = await hp.create({
        node,
        url: listener.url,
        facadePin: tls.facadePin,
        expires: Date.now() + 60000,
        required: [...LINK_CAPABILITIES],
      });
      await fp.accept(bundle);
      await enrollLink(hp, bundle.id, tls.home, bundle.secret);
      const client = await openJournalClient(hp, bundle.id, tls.home);
      assert(client);
      assertEquals((await client.hello()).managedTls, profile);
      const { grant: homeGrant } = await hp.connection(bundle.id);
      assert(homeGrant);
      const grant = await fp.active();
      return {
        node,
        facade,
        client,
        grant,
        homeGrant,
        pairingId: bundle.id,
        reopen: () =>
          ManagedTls.open({
            ...policy,
            role: 'facade',
            db,
            storeDir: `${tls.dir}/${side}`,
            pairings: fp,
          }),
      };
    };
    const first = await pairFacade(nodes[0]);
    return {
      dir: tls.dir,
      homeStore,
      home,
      homeFor,
      first,
      pairFacade,
      facade: first.facade,
      client: first.client,
      grant: first.grant,
      homeGrant: first.homeGrant,
      pairingId: first.pairingId,
      async issue(pkcs8: string): Promise<Chain> {
        const csr = await csrFor(pkcs8, name, AbortSignal.timeout(5000));
        await Deno.writeFile(
          `${tls.dir}/regression.csr`,
          Buffer.from(csr, 'base64url'),
        );
        await Deno.writeTextFile(
          `${tls.dir}/regression.ext`,
          `subjectAltName=DNS:${name}\nextendedKeyUsage=serverAuth\n`,
        );
        const result = await new DiagnosticCommand('openssl', {
          args: [
            'x509',
            '-req',
            '-in',
            'regression.csr',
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
            'regression.ext',
          ],
          cwd: tls.dir,
          stdout: 'piped',
          stderr: 'piped',
        }).output();
        assert(result.success, new TextDecoder().decode(result.stderr));
        return {
          leaf: new TextDecoder().decode(result.stdout),
          intermediates: [],
        };
      },
      close: async () => {
        for (const listener of listeners.reverse()) await listener.close();
        for (const store of facadeStores.reverse()) await store.close();
        await homeStore.close();
        await tls.close();
      },
    };
  } catch (error) {
    for (const listener of listeners.reverse()) await listener.close();
    for (const store of facadeStores.reverse()) await store.close();
    await homeStore.close();
    await tls.close();
    throw error;
  }
}

Deno.test('facade publish rejects after Home delegates the ACME thumbprint', async () => {
  const f = await custodyFixture();
  try {
    const thumbprint = 'A'.repeat(43);
    await f.home.reconcile(f.client, profile, undefined, thumbprint);
    assertEquals(await f.facade.acmeThumbprint(f.grant), thumbprint);
    const cut = await f.facade.issuance(f.grant);
    assert(cut);
    const chain = await f.issue(cut.pkcs8);
    const error = await assertRejects(() =>
      f.facade.publish(f.grant, cut, chain)
    );
    assertEquals((error as { code?: string }).code, 'TLS_DIVERGED');
    assertEquals(await f.facade.installed(f.grant), undefined);
  } finally {
    await f.close();
  }
});

Deno.test('fallback to one node clears delegated ACME custody for local issuance', async () => {
  const f = await custodyFixture();
  try {
    const thumbprint = 'B'.repeat(43);
    await f.home.reconcile(f.client, profile, undefined, thumbprint);
    assertEquals(await f.facade.acmeThumbprint(f.grant), thumbprint);

    const single = await f.homeFor([nodes[0]]);
    await single.reconcile(f.client, profile);
    assertEquals(await f.facade.acmeThumbprint(f.grant), undefined);
    assertEquals((await single.status(f.pairingId))?.thumbprint, undefined);

    const cut = await f.facade.issuance(f.grant);
    assert(cut);
    const receipt = await f.facade.publish(
      f.grant,
      cut,
      await f.issue(cut.pkcs8),
    );
    assertEquals(receipt.issue, 1);
  } finally {
    await f.close();
  }
});

Deno.test('CR 5097799923: dropped shared response still clears delegation on single-node fallback', async () => {
  const f = await custodyFixture();
  try {
    const thumbprint = 'D'.repeat(43);
    const dropped = {
      peer: f.client.peer,
      exchangeTls: async (
        ...args: Parameters<typeof f.client.exchangeTls>
      ) => {
        await f.client.exchangeTls(...args);
        throw new Error('discarded shared exchange response');
      },
    };
    await assertRejects(
      () => f.home.reconcile(dropped, profile, undefined, thumbprint),
      Error,
      'discarded shared exchange response',
    );
    assertEquals(await f.facade.acmeThumbprint(f.grant), thumbprint);
    assertEquals((await f.home.status(f.pairingId))?.thumbprint, undefined);

    const single = await f.homeFor([nodes[0]]);
    await single.reconcile(f.client, profile);
    assertEquals(await f.facade.acmeThumbprint(f.grant), undefined);
    const cut = await f.facade.issuance(f.grant);
    assert(cut);
    const receipt = await f.facade.publish(
      f.grant,
      cut,
      await f.issue(cut.pkcs8),
    );
    assertEquals(receipt.issue, 1);
  } finally {
    await f.close();
  }
});

Deno.test('CR 5097799931: single-node fallback recovers undelivered shared renewals', async (t) => {
  for (const issuing of [false, true]) {
    for (const expired of [false, true]) {
      await t.step(
        `${issuing ? 'issuing grant' : 'non-issuing sibling'}, ${
          expired ? 'expired' : 'valid'
        } issue 2`,
        async () => {
          const f = await custodyFixture();
          try {
            const issuer = f.first;
            const sibling = await f.pairFacade(nodes[1]);
            const target = issuing ? issuer : sibling;
            const facades = [issuer, sibling];
            const thumbprint = 'E'.repeat(43);
            for (const facade of facades) {
              await f.home.reconcile(
                facade.client,
                profile,
                undefined,
                thumbprint,
              );
            }
            const cut1 = await f.home.issuance(issuer.homeGrant);
            assert(cut1);
            const receipt1 = await f.home.installHomeIssuedChain(
              issuer.homeGrant,
              cut1,
              await f.issue(cut1.pkcs8),
            );
            assertEquals(receipt1.issue, 1);
            for (const facade of facades) {
              await f.home.reconcile(
                facade.client,
                profile,
                undefined,
                thumbprint,
              );
              assertEquals(
                (await facade.facade.installed(facade.grant))?.receipt.issue,
                1,
              );
            }

            // The target stays offline while Home publishes issue 2.
            const cut2 = await f.home.issuance(issuer.homeGrant);
            assert(cut2);
            const chain2 = await f.issue(cut2.pkcs8);
            const receipt2 = await f.home.installHomeIssuedChain(
              issuer.homeGrant,
              cut2,
              chain2,
            );
            assertEquals(receipt2.issue, 2);

            const single = await f.homeFor([target.node]);
            const clock = Date.now;
            try {
              if (expired) Date.now = () => lifetime(chain2).expires + 1;
              await single.reconcile(target.client, profile);
            } finally {
              Date.now = clock;
            }
            const delivered = issuing && !expired;
            const installed = delivered ? 2 : 1;
            assertEquals(
              (await target.facade.installed(target.grant))?.receipt.issue,
              installed,
            );
            const homeState = await single.status(target.pairingId);
            assertEquals(homeState?.installed, installed);
            assertEquals(homeState?.acknowledged, installed);
            assertEquals(homeState?.thumbprint, undefined);
            assertEquals(
              await target.facade.acmeThumbprint(target.grant),
              undefined,
            );

            const localCut = await target.facade.issuance(target.grant);
            assert(localCut);
            const localReceipt = await target.facade.publish(
              target.grant,
              localCut,
              await f.issue(localCut.pkcs8),
            );
            assertEquals(localReceipt.issue, installed + 1);
          } finally {
            await f.close();
          }
        },
      );
    }
  }
});

Deno.test('CR 5098185997: stale sibling grants share the fleet issue fence', async () => {
  const f = await custodyFixture();
  try {
    const issuer = f.first;
    const sibling = await f.pairFacade(nodes[1]);
    const thumbprint = 'F'.repeat(43);
    for (const facade of [issuer, sibling]) {
      await f.home.reconcile(
        facade.client,
        profile,
        undefined,
        thumbprint,
      );
    }
    const cut1 = await f.home.issuance(issuer.homeGrant);
    assert(cut1);
    await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut1,
      await f.issue(cut1.pkcs8),
    );
    for (const facade of [issuer, sibling]) {
      await f.home.reconcile(
        facade.client,
        profile,
        undefined,
        thumbprint,
      );
    }

    const cut2 = await f.home.issuance(issuer.homeGrant);
    assert(cut2);
    const receipt2 = await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut2,
      await f.issue(cut2.pkcs8),
    );
    assertEquals(receipt2.issue, 2);

    // The sibling still has issue 1 installed in its own scope.
    const cut3 = await f.home.issuance(sibling.homeGrant);
    assert(cut3);
    const receipt3 = await f.home.installHomeIssuedChain(
      sibling.homeGrant,
      cut3,
      await f.issue(cut3.pkcs8),
    );
    await f.home.reconcile(issuer.client, profile, undefined, thumbprint);
    assertEquals(receipt3.issue, 3);
    const installed = await issuer.facade.installed(issuer.grant);
    assertEquals(installed?.receipt.issue, 3);
    assertEquals(installed?.receipt.chainDigest, receipt3.chainDigest);
  } finally {
    await f.close();
  }
});

Deno.test('CR 5098186003: expired rollback retains acknowledged files across reopen', async () => {
  const f = await custodyFixture();
  try {
    const issuer = f.first;
    const thumbprint = 'G'.repeat(43);
    await f.home.reconcile(issuer.client, profile, undefined, thumbprint);
    const cut1 = await f.home.issuance(issuer.homeGrant);
    assert(cut1);
    const chain1 = await f.issue(cut1.pkcs8);
    const receipt1 = await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut1,
      chain1,
    );
    await f.home.reconcile(issuer.client, profile, undefined, thumbprint);

    const cut2 = await f.home.issuance(issuer.homeGrant);
    assert(cut2);
    const chain2 = await f.issue(cut2.pkcs8);
    const receipt2 = await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut2,
      chain2,
    );
    assertEquals(receipt2.issue, 2);

    const single = await f.homeFor([issuer.node]);
    const clock = Date.now;
    try {
      Date.now = () => lifetime(chain2).expires + 1;
      await single.reconcile(issuer.client, profile);
    } finally {
      Date.now = clock;
    }
    assertEquals((await single.status(issuer.pairingId))?.installed, 1);

    const reopened = await f.homeFor([issuer.node]);
    assertEquals(await reopened.installed(issuer.homeGrant), {
      ...chain1,
      receipt: receipt1,
    });
    const restoredCut = await reopened.issuance(issuer.homeGrant);
    assert(restoredCut);
    assertEquals(restoredCut.predecessor, 1);
    assertEquals(restoredCut.key, cut1.key);
    assertEquals(restoredCut.pkcs8, cut1.pkcs8);
  } finally {
    await f.close();
  }
});

Deno.test('CR 5098186013: expired rollback restores a rotated pending key', async () => {
  const f = await custodyFixture();
  try {
    const issuer = f.first;
    const thumbprint = 'H'.repeat(43);
    await f.home.reconcile(issuer.client, profile, undefined, thumbprint);
    const cut1 = await f.home.issuance(issuer.homeGrant);
    assert(cut1);
    await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut1,
      await f.issue(cut1.pkcs8),
    );
    await f.home.reconcile(issuer.client, profile, undefined, thumbprint);

    const rotated = await f.home.rotateShared(issuer.pairingId);
    assertEquals(rotated.generation, 2);
    await f.home.reconcile(issuer.client, profile, undefined, thumbprint);
    const cut2 = await f.home.issuance(issuer.homeGrant);
    assert(cut2);
    assertEquals(cut2.key.generation, rotated.generation);
    const chain2 = await f.issue(cut2.pkcs8);
    const receipt2 = await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut2,
      chain2,
    );
    assertEquals(receipt2.issue, 2);

    const single = await f.homeFor([issuer.node]);
    const clock = Date.now;
    try {
      Date.now = () => lifetime(chain2).expires + 1;
      await single.reconcile(issuer.client, profile);
    } finally {
      Date.now = clock;
    }
    const reopened = await f.homeFor([issuer.node]);
    const rolledBack = await reopened.status(issuer.pairingId);
    assertEquals(
      [rolledBack?.installed, rolledBack?.active, rolledBack?.pending],
      [1, 1, rotated.generation],
    );

    const localCut = await issuer.facade.issuance(issuer.grant);
    assert(localCut);
    assertEquals(localCut.key.generation, rotated.generation);
    const localReceipt = await issuer.facade.publish(
      issuer.grant,
      localCut,
      await f.issue(localCut.pkcs8),
    );
    assertEquals(localReceipt.issue, 2);
    await reopened.reconcile(issuer.client, profile);
    const advanced = await reopened.status(issuer.pairingId);
    assertEquals(
      [advanced?.installed, advanced?.active, advanced?.pending],
      [2, rotated.generation, undefined],
    );
  } finally {
    await f.close();
  }
});

Deno.test('CR 5098564003: legacy single-facade reopen tolerates collected acknowledged chain files', async () => {
  const f = await custodyFixture();
  try {
    const issuer = f.first;
    const thumbprint = 'I'.repeat(43);
    await f.home.reconcile(issuer.client, profile, undefined, thumbprint);
    const cut1 = await f.home.issuance(issuer.homeGrant);
    assert(cut1);
    const receipt1 = await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut1,
      await f.issue(cut1.pkcs8),
    );
    await f.home.reconcile(issuer.client, profile, undefined, thumbprint);

    const cut2 = await f.home.issuance(issuer.homeGrant);
    assert(cut2);
    const chain2 = await f.issue(cut2.pkcs8);
    const receipt2 = await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut2,
      chain2,
    );
    assertEquals([receipt1.issue, receipt2.issue], [1, 2]);

    const db = await f.homeStore.server();
    await db.execute(
      'UPDATE facade_tls_state SET acme_thumbprint=NULL WHERE pairing=?',
      [issuer.pairingId],
    );
    const [legacy] = await db.query(
      'SELECT installed_issue,chain_acked,acme_thumbprint FROM facade_tls_state WHERE pairing=?',
      [issuer.pairingId],
    );
    assert(legacy);
    assertEquals(
      [legacy.installed_issue, legacy.chain_acked, legacy.acme_thumbprint],
      [2, 1, null],
    );
    await Deno.remove(
      `${f.dir}/home-regression/managed-tls/chain-${receipt1.chainDigest}`,
    );

    const reopened = await f.homeFor([issuer.node]);
    assertEquals(await reopened.installed(issuer.homeGrant), {
      ...chain2,
      receipt: receipt2,
    });
    const state = await reopened.status(issuer.pairingId);
    assertEquals([state?.installed, state?.acknowledged], [2, 1]);
  } finally {
    await f.close();
  }
});

Deno.test('CR 5098564008: returning facade receives a conflicting shared chain under a fresh issue', async () => {
  const f = await custodyFixture();
  try {
    const issuer = await f.pairFacade(nodes[1]);
    const sibling = f.first;
    const facades = [issuer, sibling];
    const thumbprint = 'J'.repeat(43);
    for (const facade of facades) {
      await f.home.reconcile(
        facade.client,
        profile,
        undefined,
        thumbprint,
      );
    }
    const cut1 = await f.home.issuance(issuer.homeGrant);
    assert(cut1);
    await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut1,
      await f.issue(cut1.pkcs8),
    );
    for (const facade of facades) {
      await f.home.reconcile(
        facade.client,
        profile,
        undefined,
        thumbprint,
      );
    }

    // B receives shared issue 2 while A remains on issue 1.
    const sharedCut2 = await f.home.issuance(sibling.homeGrant);
    assert(sharedCut2);
    const sharedReceipt2 = await f.home.installHomeIssuedChain(
      sibling.homeGrant,
      sharedCut2,
      await f.issue(sharedCut2.pkcs8),
    );
    assertEquals(sharedReceipt2.issue, 2);
    await f.home.reconcile(sibling.client, profile, undefined, thumbprint);

    // A falls back alone, then publishes and reports a different local issue 2.
    const single = await f.homeFor([issuer.node]);
    await single.reconcile(issuer.client, profile);
    const localCut2 = await issuer.facade.issuance(issuer.grant);
    assert(localCut2);
    const localReceipt2 = await issuer.facade.publish(
      issuer.grant,
      localCut2,
      await f.issue(localCut2.pkcs8),
    );
    assertEquals(localReceipt2.issue, 2);
    assertNotEquals(localReceipt2.chainDigest, sharedReceipt2.chainDigest);
    await single.reconcile(issuer.client, profile);

    const shared = await f.homeFor(nodes.slice(0, 2));
    await shared.reconcile(issuer.client, profile, undefined, thumbprint);
    await shared.reconcile(sibling.client, profile, undefined, thumbprint);
    for (const facade of facades) {
      const installed = await facade.facade.installed(facade.grant);
      assertEquals(installed?.receipt.issue, 3);
      assertEquals(installed?.receipt.chainDigest, sharedReceipt2.chainDigest);
      assertEquals(
        await facade.facade.acmeThumbprint(facade.grant),
        thumbprint,
      );
      const state = await shared.status(facade.pairingId);
      assertEquals([state?.installed, state?.acknowledged], [3, 3]);
    }
    assertEquals(
      await shared.homeMultiReady(
        thumbprint,
        new Set(facades.map((facade) => facade.pairingId)),
      ),
      true,
    );
  } finally {
    await f.close();
  }
});

Deno.test('CR 5099032399: delegated legacy facade reopens without its acknowledged chain file', async () => {
  const f = await custodyFixture();
  try {
    const issuer = f.first;
    const single = await f.homeFor([issuer.node]);
    await single.reconcile(issuer.client, profile);
    const cut1 = await issuer.facade.issuance(issuer.grant);
    assert(cut1);
    const receipt1 = await issuer.facade.publish(
      issuer.grant,
      cut1,
      await f.issue(cut1.pkcs8),
    );
    await single.reconcile(issuer.client, profile);
    await single.reconcile(issuer.client, profile); // ACK issue 1 on the facade.

    const shared = await f.homeFor(nodes.slice(0, 2));
    const cut2 = await shared.issuance(issuer.homeGrant);
    assert(cut2);
    const chain2 = await f.issue(cut2.pkcs8);
    const receipt2 = await shared.installHomeIssuedChain(
      issuer.homeGrant,
      cut2,
      chain2,
    );
    assertEquals([receipt1.issue, receipt2.issue], [1, 2]);
    await Deno.remove(
      `${f.dir}/facade-regression/managed-tls/chain-${receipt1.chainDigest}`,
    );

    const thumbprint = 'K'.repeat(43);
    await shared.reconcile(issuer.client, profile, undefined, thumbprint);
    assertEquals(await issuer.facade.acmeThumbprint(issuer.grant), thumbprint);
    const state = await issuer.facade.status(issuer.pairingId);
    assertEquals([state?.installed, state?.acknowledged], [2, 1]);

    const reopened = await issuer.reopen();
    assertEquals(await reopened.installed(issuer.grant), {
      ...chain2,
      receipt: receipt2,
    });
  } finally {
    await f.close();
  }
});

Deno.test('CR 5099032411: dropped renumbered response reserves its issue for later allocation', async () => {
  const f = await custodyFixture();
  try {
    const issuer = await f.pairFacade(nodes[1]);
    const sibling = f.first;
    const thumbprint = 'L'.repeat(43);
    for (const facade of [issuer, sibling]) {
      await f.home.reconcile(
        facade.client,
        profile,
        undefined,
        thumbprint,
      );
    }
    const cut1 = await f.home.issuance(issuer.homeGrant);
    assert(cut1);
    await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut1,
      await f.issue(cut1.pkcs8),
    );
    for (const facade of [issuer, sibling]) {
      await f.home.reconcile(
        facade.client,
        profile,
        undefined,
        thumbprint,
      );
    }

    const sharedCut2 = await f.home.issuance(sibling.homeGrant);
    assert(sharedCut2);
    const sharedReceipt2 = await f.home.installHomeIssuedChain(
      sibling.homeGrant,
      sharedCut2,
      await f.issue(sharedCut2.pkcs8),
    );
    await f.home.reconcile(sibling.client, profile, undefined, thumbprint);

    // The renumbered facade has local issue 2; its sibling holds shared issue 2.
    const single = await f.homeFor([issuer.node]);
    await single.reconcile(issuer.client, profile);
    const localCut2 = await issuer.facade.issuance(issuer.grant);
    assert(localCut2);
    const localReceipt2 = await issuer.facade.publish(
      issuer.grant,
      localCut2,
      await f.issue(localCut2.pkcs8),
    );
    assertNotEquals(localReceipt2.chainDigest, sharedReceipt2.chainDigest);
    await single.reconcile(issuer.client, profile);

    const shared = await f.homeFor(nodes.slice(0, 2));
    await shared.reconcile(sibling.client, profile, undefined, thumbprint);
    const dropped = {
      peer: issuer.client.peer,
      exchangeTls: async (
        ...args: Parameters<typeof issuer.client.exchangeTls>
      ) => {
        await issuer.client.exchangeTls(...args);
        throw new Error('dropped renumbered issue 3 response');
      },
    };
    await assertRejects(
      () => shared.reconcile(dropped, profile, undefined, thumbprint),
      Error,
      'dropped renumbered issue 3 response',
    );
    const installed3 = await issuer.facade.installed(issuer.grant);
    assertEquals(installed3?.receipt.issue, 3);
    assertEquals(installed3?.receipt.chainDigest, sharedReceipt2.chainDigest);
    const db = await f.homeStore.server();
    const [reserved] = await db.query(
      'SELECT chain_digest FROM facade_tls_issues WHERE pairing=? AND issue=3',
      [issuer.pairingId],
    );
    assertEquals(reserved?.chain_digest, sharedReceipt2.chainDigest);

    const cut4 = await shared.issuance(sibling.homeGrant);
    assert(cut4);
    assertEquals(cut4.predecessor, 3);
    const receipt4 = await shared.installHomeIssuedChain(
      sibling.homeGrant,
      cut4,
      await f.issue(cut4.pkcs8),
    );
    assertEquals(receipt4.issue, 4);
    await shared.reconcile(issuer.client, profile, undefined, thumbprint);
    const installed4 = await issuer.facade.installed(issuer.grant);
    assertEquals(installed4?.receipt.issue, 4);
    assertEquals(installed4?.receipt.chainDigest, receipt4.chainDigest);
  } finally {
    await f.close();
  }
});

Deno.test('CR 5098940198: expired rollback retains its issue across shared scopes', async () => {
  const f = await custodyFixture();
  try {
    const issuer = f.first;
    const sibling = await f.pairFacade(nodes[1]);
    const thumbprint = 'M'.repeat(43);
    for (const facade of [issuer, sibling]) {
      await f.home.reconcile(
        facade.client,
        profile,
        undefined,
        thumbprint,
      );
    }
    const cut1 = await f.home.issuance(issuer.homeGrant);
    assert(cut1);
    await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut1,
      await f.issue(cut1.pkcs8),
    );
    for (const facade of [issuer, sibling]) {
      await f.home.reconcile(
        facade.client,
        profile,
        undefined,
        thumbprint,
      );
    }

    const cut2 = await f.home.issuance(issuer.homeGrant);
    assert(cut2);
    const chain2 = await f.issue(cut2.pkcs8);
    const receipt2 = await f.home.installHomeIssuedChain(
      issuer.homeGrant,
      cut2,
      chain2,
    );
    assertEquals(receipt2.issue, 2);
    const single = await f.homeFor([issuer.node]);
    const clock = Date.now;
    try {
      Date.now = () => lifetime(chain2).expires + 1;
      await single.reconcile(issuer.client, profile);
    } finally {
      Date.now = clock;
    }
    assertEquals((await single.status(issuer.pairingId))?.installed, 1);
    const db = await f.homeStore.server();
    const [retained] = await db.query(
      'SELECT chain_digest FROM facade_tls_issues WHERE pairing=? AND issue=2',
      [issuer.pairingId],
    );
    assertEquals(retained?.chain_digest, receipt2.chainDigest);

    // Allocate from the sibling scope: the retained issuing-scope row still fences it.
    const shared = await f.homeFor(nodes.slice(0, 2));
    const cut3 = await shared.issuance(sibling.homeGrant);
    assert(cut3);
    assertEquals(cut3.predecessor, 2);
    const receipt3 = await shared.installHomeIssuedChain(
      sibling.homeGrant,
      cut3,
      await f.issue(cut3.pkcs8),
    );
    assertEquals(receipt3.issue, 3);
  } finally {
    await f.close();
  }
});

Deno.test('expired Home chain does not block shared key and thumbprint exchange', async () => {
  const f = await custodyFixture();
  try {
    await f.home.rotateShared(f.pairingId);
    const cut = await f.home.issuance(f.homeGrant);
    assert(cut);
    const chain = await f.issue(cut.pkcs8);
    await f.home.installHomeIssuedChain(f.homeGrant, cut, chain);

    const thumbprint = 'C'.repeat(43);
    const clock = Date.now;
    try {
      Date.now = () => lifetime(chain).expires + 1;
      await f.home.reconcile(f.client, profile, undefined, thumbprint);
    } finally {
      Date.now = clock;
    }
    const imported = await f.facade.issuance(f.grant);
    assert(imported);
    assertEquals(imported.key, cut.key);
    assertEquals(await f.facade.acmeThumbprint(f.grant), thumbprint);
    assertEquals(await f.facade.installed(f.grant), undefined);
    assertEquals(await f.home.homeNodeReady(f.pairingId, thumbprint), true);
  } finally {
    await f.close();
  }
});

Deno.test('Home issues once for a multi-facade fleet, retries validation, adds a facade and rotates the shared key', async () => {
  const tls = await facadeTls();
  const home = await openStore({
    dir: `${tls.dir}/home-store`,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  let ca: Awaited<ReturnType<typeof scriptedAcme>> | undefined;
  let homeAcme: HomeAcme | undefined;
  let now = Math.floor(Date.now() / 1000) * 1000;
  const cleanup: (() => Promise<unknown>)[] = [];
  try {
    const tenant = await openTenant(home, name, { create: true });
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      tls.homePin,
    );
    const validate = async (
      chain: Chain,
      selected: TlsProfile,
      signal?: AbortSignal,
    ) => {
      assert(ca, 'CA exists before chain validation');
      await managedTlsPolicy(selected, { issuedRoots: [ca.issuedRoot] })
        .validate(chain, selected, signal);
    };

    const pairFacade = async (nodeId: string) => {
      const store = await openStore({
        dir: `${tls.dir}/${nodeId}`,
        library: './.native/libturso_ffi.so',
        checkpointlogbytes: 65536,
        maxopenfiles: 8,
        idleseconds: 300,
      }, { schemas: { server: serverSchema, tenant: tenantSchema } });
      cleanup.push(() => store.close());
      const db = await store.server();
      const identity = await initializeNode(db, name, nodeId);
      const pairings = new Pairings(
        db,
        identity.signer(),
        identity.publicKey,
        tls.facadePin,
        identity,
      );
      const custody = await ManagedTls.open({
        role: 'facade',
        db,
        storeDir: `${tls.dir}/${nodeId}`,
        pairings,
        profile,
        validate,
      });
      const listener = await startLinkTransport({
        hostname: '127.0.0.1',
        port: 0,
        tls: tls.facade,
        authorize: (pin) => pairings.allowsHome(pin),
        handle: linkHandler({
          server: name,
          node: nodeId,
          incarnation: identity.incarnation,
          pairings: () => Promise.resolve(pairings),
          journal: new Journal(db, LINK_SUPPORTED),
          limits: { maxItems: 100, maxBytes: 10000 },
          managedTlsProfile: profile,
          managedTls: () => Promise.resolve(custody),
        }),
      });
      cleanup.push(() => listener.close());
      const bundle = await hp.create({
        node: nodeId,
        url: listener.url,
        facadePin: tls.facadePin,
        expires: Date.now() + 60000,
        required: [...LINK_CAPABILITIES],
      });
      await pairings.accept(bundle);
      await enrollLink(hp, bundle.id, tls.home, bundle.secret);
      const client = await openJournalClient(hp, bundle.id, tls.home);
      assert(client);
      assertEquals((await client.hello()).managedTls, profile);
      const { grant: homeGrant } = await hp.connection(bundle.id);
      assert(homeGrant);
      const grant = await pairings.active();
      return {
        nodeId,
        store,
        db,
        pairings,
        custody,
        listener,
        client,
        bundleId: bundle.id,
        homeGrant,
        grant,
        acme: undefined as FacadeAcme | undefined,
        servingReady: true,
      };
    };

    const facades = [await pairFacade(nodes[0]), await pairFacade(nodes[1])];
    const homeOwner = await ManagedTls.open({
      role: 'home',
      db: await home.server(),
      storeDir: `${tls.dir}/home-store`,
      pairings: hp,
      configuredNodes: nodes,
      profile,
      validate,
    });
    const initialIntent = await homeOwner.rotate(facades[0].bundleId);
    const initial = await homeOwner.issuance(facades[0].homeGrant);
    assert(initial, 'shared Home key is durable before issuance');
    assertEquals(initial.key.generation, initialIntent.generation);

    const probe = async (authorization: string) => {
      for (const facade of facades) {
        assert(facade.acme, 'facade challenge listener exists');
        assertEquals(await challenge(facade.acme.challengePort), {
          status: 200,
          body: authorization,
          type: 'application/octet-stream',
          cache: 'no-store',
        });
      }
    };
    const caOptions = {
      name,
      initialKey: initial.key.keyId,
      candidateKey: initial.key.keyId,
      probe,
    };
    ca = await scriptedAcme(caOptions);
    homeAcme = await HomeAcme.open({
      db: await home.server(),
      storeDir: `${tls.dir}/home-store`,
      profile,
      authority: () =>
        Promise.resolve({
          custody: homeOwner,
          grant: facades[0].homeGrant,
          pairings: hp,
        }),
      testing: {
        directory: ca.directory,
        apiRoots: ca.apiRoots,
        now: () => now,
        random: () => 0.5,
      },
    });
    const thumbprint = await homeAcme.homeThumbprint();
    assertEquals(thumbprint.length, 43);
    assertThrows(() => homeAcme!.challengePort);

    const addFacadeAcme = async (facade: (typeof facades)[number]) => {
      facade.acme = await FacadeAcme.open({
        db: facade.db,
        storeDir: `${tls.dir}/${facade.nodeId}`,
        profile,
        authority: () =>
          Promise.resolve({
            custody: facade.custody,
            grant: facade.grant,
            pairings: facade.pairings,
          }),
        testing: {
          directory: ca!.directory,
          apiRoots: ca!.apiRoots,
          bind: { transport: 'tcp', hostname: '127.0.0.1', port: 0 },
          now: () => now,
          random: () => 0.5,
        },
      });
      cleanup.push(() => facade.acme!.close());
    };
    for (const facade of facades) await addFacadeAcme(facade);

    const sync = async (facade: (typeof facades)[number]) => {
      await homeOwner.reconcile(
        facade.client,
        profile,
        undefined,
        thumbprint,
      );
    };
    assertEquals(await homeOwner.homeMultiReady(thumbprint, new Set()), false);
    await sync(facades[0]);
    assertEquals(await homeOwner.homeMultiReady(thumbprint, new Set()), true);
    assertEquals(
      await homeOwner.homeMultiReady(
        thumbprint,
        new Set([facades[0].bundleId]),
      ),
      true,
    );
    assertEquals(
      await homeOwner.homeMultiReady(
        thumbprint,
        new Set([facades[1].bundleId]),
      ),
      false,
      'an online unsynced facade holds the order',
    );
    await sync(facades[1]);
    assertEquals(
      await homeOwner.homeMultiReady(
        thumbprint,
        new Set(facades.map((facade) => facade.bundleId)),
      ),
      true,
    );
    for (const facade of facades) {
      assertEquals(
        await facade.custody.acmeThumbprint(facade.grant),
        thumbprint,
      );
      assertEquals(
        await facade.acme!.step(facade.grant, {
          custody: facade.custody,
          pairings: facade.pairings,
        }),
        { state: 'idle' },
      );
      const issued = await facade.custody.issuance(facade.grant);
      assertEquals(issued?.key, initial.key);
      assert(issued?.pkcs8 === initial.pkcs8, 'shared private key bytes match');
    }
    assertEquals(ca.stats().attempts, 0, 'facades never run competing orders');

    type ServingNode = {
      custody: ManagedTls;
      grant: Grant;
      pairings: Pairings;
      servingReady?: boolean;
    };
    const serve = (node: ServingNode) => {
      const port = unusedPort();
      const https = new ManagedHttps(
        [{ hostname: '127.0.0.1', port }],
        () => new Response('ok'),
        0,
        () => {},
      );
      const close = followManagedMaterial(
        https,
        () =>
          Promise.resolve({
            custody: node.custody,
            grant: node.grant,
            pairings: node.pairings,
          }),
        () => node.servingReady !== false,
        () => {},
      );
      cleanup.push(close);
      return { port, https };
    };
    const serving = facades.map((facade) => ({
      facade,
      server: serve(facade),
    }));
    facades[1].servingReady = false;
    const homeServer = serve({
      custody: homeOwner,
      grant: facades[0].homeGrant,
      pairings: hp,
    });
    for (const { server } of serving) {
      assertEquals(server.https.status(), { ready: false, issue: null });
      await assertRejects(() =>
        verifiedResponse(server.port, [ca!.issuedRoot])
      );
    }

    ca.faults.invalidAuthorization = 'unauthorized';
    let sawRetry = false;
    let published = false;
    for (let i = 0; i < 24 && !published; i++) {
      const status = await homeAcme.step(facades[0].homeGrant, {
        custody: homeOwner,
        pairings: hp,
      });
      assertNotEquals(
        status.state,
        'paused',
        'validation failure must not pause',
      );
      if (status.state === 'retry' && status.problem === 'unauthorized') {
        sawRetry = true;
        ca.faults.invalidAuthorization = undefined;
      }
      published = status.state === 'published';
      if (!published) {
        now = Math.max(now + 1000, status.retryAt ?? now + 1000);
      }
    }
    assert(sawRetry, 'unauthorized validation retries with backoff');
    assert(published, 'Home publishes the shared certificate');
    assertEquals(ca.stats().attempts, 2, 'one failed and one successful order');
    assert(
      await homeOwner.installed(facades[0].homeGrant),
      'Home installs locally',
    );

    for (const facade of facades) await sync(facade);
    await until(
      () => Promise.resolve(homeServer.https.status()),
      (status) => status.ready,
    );
    await until(
      () => Promise.resolve(serving[0].server.https.status()),
      (status) => status.ready,
    );
    assertEquals(serving[1].server.https.status(), {
      ready: false,
      issue: null,
    });
    await assertRejects(() =>
      verifiedResponse(serving[1].server.port, [ca!.issuedRoot])
    );
    facades[1].servingReady = true;
    await until(
      () => Promise.resolve(serving[1].server.https.status()),
      (status) => status.ready,
    );
    for (
      const server of [...serving.map((entry) => entry.server), homeServer]
    ) {
      assertEquals(await verifiedResponse(server.port, [ca.issuedRoot]), {
        status: 200,
        body: 'ok',
      });
    }

    const beforeThird = ca.stats().attempts;
    const third = await pairFacade(nodes[2]);
    facades.push(third);
    await addFacadeAcme(third);
    const thirdServer = serve(third);
    assertEquals(
      await homeOwner.homeMultiReady(thumbprint, new Set([third.bundleId])),
      false,
      'a newly paired online facade syncs before any new order',
    );
    await sync(third);
    await sync(third); // Re-delivery is idempotent and returns the same receipt.
    assertEquals(
      await homeOwner.homeMultiReady(thumbprint, new Set([third.bundleId])),
      true,
    );
    assertEquals(
      ca.stats().attempts,
      beforeThird,
      'third facade needs no new order',
    );
    assertEquals(await third.custody.acmeThumbprint(third.grant), thumbprint);
    assertEquals(await challenge(third.acme!.challengePort), {
      status: 200,
      body: `${token}.${thumbprint}`,
      type: 'application/octet-stream',
      cache: 'no-store',
    });
    await until(
      () => Promise.resolve(thirdServer.https.status()),
      (status) => status.ready,
    );
    assertEquals(await verifiedResponse(thirdServer.port, [ca.issuedRoot]), {
      status: 200,
      body: 'ok',
    });
    const chainDigests = new Set<string>();
    for (const facade of facades) {
      const inventory = await facade.custody.inventory(facade.grant);
      assertEquals(inventory.active, {
        generation: initial.key.generation,
        spkiSha256: initial.key.keyId,
      });
      const installed = await facade.custody.installed(facade.grant);
      assert(installed);
      chainDigests.add(installed.receipt.chainDigest);
      const leaf = new X509Certificate(installed.leaf);
      assertEquals(leaf.subjectAltName, `DNS:${name}`);
    }
    assertEquals(chainDigests.size, 1, 'all facades receive the same chain');

    const rotated = await homeOwner.rotate(facades[0].bundleId);
    assertNotEquals(rotated.spkiSha256, initial.key.keyId);
    assertEquals(rotated.generation, initial.key.generation + 1);
    caOptions.candidateKey = rotated.spkiSha256;
    for (const facade of facades) await sync(facade);
    published = false;
    for (let i = 0; i < 16 && !published; i++) {
      const status = await homeAcme.step(facades[0].homeGrant, {
        custody: homeOwner,
        pairings: hp,
      });
      assertNotEquals(status.state, 'paused');
      published = status.state === 'published';
      if (!published) now = Math.max(now + 1000, status.retryAt ?? now + 1000);
    }
    assert(published, 'Home issues the rotated shared chain');
    assertEquals(
      ca.stats().attempts,
      beforeThird + 1,
      'rotation uses one order',
    );
    for (const facade of facades) await sync(facade);
    for (const facade of facades) {
      await until(
        () => facade.custody.inventory(facade.grant),
        (inventory) => inventory.active?.generation === rotated.generation,
      );
      assertEquals(
        (await facade.custody.inventory(facade.grant)).active,
        { generation: rotated.generation, spkiSha256: rotated.spkiSha256 },
      );
    }
    await until(
      () => Promise.resolve(thirdServer.https.status()),
      (status) => status.ready && status.issue === 2,
    );
    assertEquals(await verifiedResponse(thirdServer.port, [ca.issuedRoot]), {
      status: 200,
      body: 'ok',
    });
    assertEquals(await verifiedResponse(homeServer.port, [ca.issuedRoot]), {
      status: 200,
      body: 'ok',
    });
  } finally {
    await homeAcme?.close();
    for (const close of cleanup.reverse()) await close();
    await ca?.close();
    await home.close();
    await tls.close();
  }
});

Deno.test('multi-node Admin TLS status preserves top-level fields and exposes every observation', async () => {
  const inventory = {
    active: { generation: 1, spkiSha256: 'a'.repeat(64) },
    pending: null,
    leaf: null,
    delivery: 'none' as const,
    rotation: 'none' as const,
  };
  const nodes = [
    {
      node: 'edge_a',
      pairing: { id: 'a', state: 'paired' },
      linkReady: true,
      inventory,
    },
    {
      node: 'edge_b',
      pairing: { id: 'b', state: 'paired' },
      linkReady: false,
      inventory,
    },
  ];
  const operations = tlsOperations(
    'home',
    profile,
    () => Promise.resolve({ ...nodes[0], nodes }),
    () => Promise.resolve({ generation: 2, spkiSha256: 'b'.repeat(64) }),
  );
  const status = await operations['/v1/facade/tls/status']({}) as {
    node: string;
    pairing: { id: string; state: string };
    active: { generation: number };
    nodes: { node?: string; linkReady?: boolean }[];
  };
  assertEquals(status.node, 'edge_a');
  assertEquals(status.pairing, { id: 'a', state: 'paired' });
  assertEquals(status.active, inventory.active);
  assertEquals(status.nodes.map((node) => node.node), ['edge_a', 'edge_b']);
  assertEquals(status.nodes.map((node) => node.linkReady), [true, false]);
});
