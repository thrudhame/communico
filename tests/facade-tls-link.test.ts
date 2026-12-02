import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { request as httpsRequest } from 'node:https';
import { canonicalJson } from '#engine/canonical.ts';
import { openJournalClient } from '#engine/facade/client.ts';
import { initializeNode } from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import { enrollLink, linkHandler } from '#engine/facade/link.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import {
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LINK_VERSION,
} from '#engine/facade/protocol.ts';
import { startHomeLinkWorker } from '#engine/facade/worker.ts';
import {
  LINK_PREFIX,
  LinkClient,
  startLinkTransport,
} from '#engine/facade/transport.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { chainOf, TLS_BODY_BYTES } from '#engine/tls/wire.ts';
import { DiagnosticCommand } from './helpers/child-diagnostics.ts';
import { facadeTls } from './support/facade-tls.ts';

const server = 'logical.test';
const nodeId = 'edge_a';
const profile = { name: server, environment: 'production' } as const;
const capability = { type: 'managed-tls', version: 1 };
const route = LINK_PREFIX + 'tls/exchange';
const sha = (value: Uint8Array | string) =>
  createHash('sha256').update(value).digest('hex');

Deno.test('TLS chain parser rejects material that cannot fit in the JSON response budget', () => {
  const pem = '-----BEGIN CERTIFICATE-----\r\n' + 'A\r\n'.repeat(2700) +
    '-----END CERTIFICATE-----\r\n';
  const chain = { leaf: pem, intermediates: [pem, pem, pem, pem] };
  assert(pem.length < 8192);
  assert(Buffer.byteLength(JSON.stringify(chain)) > TLS_BODY_BYTES);
  assertThrows(
    () => chainOf(chain),
    Error,
    'managed TLS envelope too large',
  );
});

async function offerOf(generation: number) {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const der = new Uint8Array(
    await crypto.subtle.exportKey('pkcs8', pair.privateKey),
  );
  const spki = new Uint8Array(
    await crypto.subtle.exportKey('spki', pair.publicKey),
  );
  return {
    generation,
    keyId: sha(spki),
    digest: sha(der),
    pkcs8: Buffer.from(der).toString('base64'),
  };
}

async function fixture(options: {
  disabled?: boolean;
  beforeHomeValidation?: () => Promise<void>;
} = {}) {
  const tls = await facadeTls();
  const openssl = async (args: string[]) => {
    const result = await new DiagnosticCommand('openssl', {
      args,
      cwd: tls.dir,
      stdout: 'null',
      stderr: 'null',
    }).output();
    if (!result.success) throw new Error('fixture openssl refused material');
  };
  const validate = async (chain: { leaf: string }) => {
    const file = await Deno.makeTempFile({ dir: tls.dir });
    try {
      await Deno.writeTextFile(file, chain.leaf);
      await openssl([
        'verify',
        '-CAfile',
        'ca.crt',
        '-no-CApath',
        '-no-CAstore',
        '-purpose',
        'sslserver',
        '-verify_hostname',
        server,
        file,
      ]);
    } finally {
      await Deno.remove(file);
    }
  };
  const open = (side: string) =>
    openStore({
      dir: `${tls.dir}/${side}`,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  let home = await open('home');
  let facade = await open('facade');
  async function prepare(create: boolean) {
    const tenant = await openTenant(home, server, { create });
    const db = await facade.server();
    const node = await initializeNode(db, server, nodeId);
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      tls.homePin,
    );
    const fp = new Pairings(
      db,
      node.signer(),
      node.publicKey,
      tls.facadePin,
      node,
    );
    // Resolve only on the new route: the RED tree still runs real, otherwise
    // unmodified mTLS enrollment and the base link without this owner.
    const custodyPath = '../api/engine/tls/custody.ts';
    const load = () =>
      import(custodyPath).then(({ ManagedTls }) =>
        ManagedTls.open({
          role: 'facade',
          db,
          storeDir: `${tls.dir}/facade`,
          pairings: fp,
          profile,
          validate,
        })
      );
    let owner: ReturnType<typeof load> | undefined;
    const journal = new Journal(db, LINK_SUPPORTED);
    const managed = {
      managedTlsProfile: options.disabled ? undefined : profile,
      managedTls: () => options.disabled ? undefined : owner ??= load(),
    };
    return {
      hp,
      fp,
      node,
      journal,
      owner: () => owner ??= load(),
      homeOwner: () =>
        import(custodyPath).then(async ({ ManagedTls }) =>
          await ManagedTls.open({
            role: 'home',
            db: await home.server(),
            storeDir: `${tls.dir}/home`,
            pairings: hp,
            profile,
            configuredNodes: [nodeId],
            validate: async (chain: { leaf: string }) => {
              await options.beforeHomeValidation?.();
              await validate(chain);
            },
          })
        ),
      handle: linkHandler({
        ...managed,
        server,
        node: nodeId,
        incarnation: node.incarnation,
        pairings: () => Promise.resolve(fp),
        journal,
        limits: { maxItems: 100, maxBytes: 10000 },
      }),
    };
  }
  let pair = await prepare(true);
  let cut = false;
  let admission: (() => void) | undefined;
  const transport = await startLinkTransport({
    hostname: '127.0.0.1',
    port: 0,
    tls: tls.facade,
    authorize: async (pin) => {
      const allowed = await pair.fp.allowsHome(pin);
      if (allowed) admission?.();
      return allowed;
    },
    handle: async (req, pin) => {
      const res = await pair.handle(req, pin);
      if (cut && new URL(req.url).pathname === route) {
        cut = false;
        await res.body?.cancel();
        // Flush part of the JSON, then sever the actual mTLS response.
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{'));
            },
            pull(controller) {
              controller.error(new Error('fixture response cut'));
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return res;
    },
  });
  const wire = new LinkClient(tls.home, {
    url: transport.url,
    pin: tls.facadePin,
  });
  const bundle = await pair.hp.create({
    node: nodeId,
    url: transport.url,
    facadePin: tls.facadePin,
    expires: Date.now() + 60000,
    required: [...LINK_CAPABILITIES],
  });
  const envelope = {
    protocol: LINK_VERSION,
    server,
    required: LINK_CAPABILITIES,
    source: 'home',
    incarnation: bundle.id,
    pairing: bundle.id,
  };
  return {
    tls,
    origins: { url: transport.url, pin: tls.facadePin },
    envelope,
    wire,
    owner: () => pair.owner(),
    homeOwner: () => pair.homeOwner(),
    homeDB: () => home.server(),
    facadeDB: () => facade.server(),
    facadeJournal: () => pair.journal,
    homePairings: () => pair.hp,
    activeGrant: () => pair.fp.active(),
    client: () => openJournalClient(pair.hp, bundle.id, tls.home),
    async issue(pkcs8: string) {
      const file = await Deno.makeTempFile({ dir: tls.dir });
      try {
        await Deno.writeFile(file, Buffer.from(pkcs8, 'base64'));
        await Deno.writeTextFile(
          `${tls.dir}/leaf.ext`,
          `subjectAltName=DNS:${server}\nextendedKeyUsage=serverAuth\n`,
        );
        await openssl([
          'req',
          '-new',
          '-key',
          file,
          '-keyform',
          'DER',
          '-out',
          'leaf.csr',
          '-subj',
          `/CN=${server}`,
        ]);
        await openssl([
          'x509',
          '-req',
          '-in',
          'leaf.csr',
          '-CA',
          'ca.crt',
          '-CAkey',
          'ca.key',
          '-CAcreateserial',
          '-out',
          'leaf.crt',
          '-days',
          '1',
          '-extfile',
          'leaf.ext',
        ]);
        return {
          leaf: await Deno.readTextFile(`${tls.dir}/leaf.crt`),
          intermediates: [],
        };
      } finally {
        await Deno.remove(file);
      }
    },
    revoke: async () => {
      const signed = await pair.hp.revoke(bundle.id);
      await pair.fp.retire(signed, tls.homePin);
    },
    accept: () => pair.fp.accept(bundle),
    cut: () => cut = true,
    async cutUpload(body: string) {
      const admitted = Promise.withResolvers<void>();
      admission = admitted.resolve;
      const request = httpsRequest(transport.url + route, {
        ...tls.home,
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        headers: { 'content-length': Buffer.byteLength(body) },
      });
      const closed = Promise.withResolvers<void>();
      request.on('error', () => {});
      request.on('close', () => closed.resolve());
      request.write(body.slice(0, -2));
      try {
        await Promise.race([
          admitted.promise,
          closed.promise.then(() => {
            throw new Error('upload never admitted');
          }),
        ]);
      } finally {
        admission = undefined;
        request.destroy();
        await closed.promise;
      }
    },
    async enroll() {
      await pair.fp.accept(bundle);
      await enrollLink(pair.hp, bundle.id, tls.home, bundle.secret);
      const grant = await pair.fp.active();
      return {
        node: nodeId,
        incarnation: pair.node.incarnation,
        revision: grant.body.revision,
        grant: sha(canonicalJson(grant)),
      };
    },
    async reopen() {
      await facade.close();
      await home.close();
      home = await open('home');
      facade = await open('facade');
      pair = await prepare(false);
    },
    async close() {
      await transport.close();
      await facade.close();
      await home.close();
      await tls.close();
    },
  };
}

Deno.test('authenticated TLS exchange recovers the exact installed generation after a severed response and restart', async () => {
  const f = await fixture();
  try {
    const binding = await f.enroll();
    const hello = await f.wire.fetch(LINK_PREFIX + 'hello', {
      headers: { 'x-communico-link': JSON.stringify(f.envelope) },
    });
    assertEquals(hello.status, 200);
    assertEquals((await hello.json()).incarnation, binding.incarnation);
    const offer = await offerOf(1);
    const body = JSON.stringify({
      ...f.envelope,
      required: [...LINK_CAPABILITIES, capability],
      binding,
      profile,
      offer,
    });
    const exchange = () => f.wire.fetch(route, { method: 'POST', body });
    f.cut();
    await assertRejects(async () => (await exchange()).json());
    const rows = await (await f.facadeDB()).query(
      'SELECT generation,digest,key_id FROM facade_tls_keys',
    );
    assertEquals(
      rows.map((row: Record<string, unknown>) => ({
        generation: Number(row.generation),
        digest: row.digest,
        key_id: row.key_id,
      })),
      [{
        generation: offer.generation,
        digest: offer.digest,
        key_id: offer.keyId,
      }],
    );
    await f.reopen();
    const response = await exchange();
    assertEquals(
      response.status,
      200,
      'exact key offer must replay after response loss',
    );
    const receipt = await response.json();
    assertEquals(receipt.keyReceipt, {
      generation: offer.generation,
      keyId: offer.keyId,
      digest: offer.digest,
    });
    assert(!JSON.stringify(receipt).includes(offer.pkcs8));
    assertEquals(await (await exchange()).json(), receipt);
  } finally {
    await f.close();
  }
});

Deno.test('poll-only TLS delivery survives late ACKs and keeps ordinary reconciliation independent', async () => {
  const validating = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let paused = false;
  const f = await fixture({
    beforeHomeValidation: async () => {
      if (paused) {
        validating.resolve();
        await resume.promise;
      }
    },
  });
  let worker: ReturnType<typeof startHomeLinkWorker> | undefined;
  try {
    await f.enroll();
    const id = f.envelope.pairing;
    const home = await f.homeOwner();
    const edge = await f.owner();
    const client = await f.client();
    const hello = await client.hello();
    assert(hello.managedTls);
    await assertRejects(
      () =>
        home.reconcile(client, {
          ...hello.managedTls!,
          environment: 'staging',
        }),
      Error,
      'managed TLS not negotiated',
    );
    await home.reconcile(client, hello.managedTls);
    const grant = await f.activeGrant();
    const imported = await edge.issuance(grant);
    assert(imported);
    const first = await edge.publish(
      grant,
      imported,
      await f.issue(imported.pkcs8),
    );
    assertEquals(
      await edge.publish(grant, imported, await f.issue(imported.pkcs8)).catch((
        error: { code: string },
      ) => error.code),
      'TLS_DIVERGED',
    );
    const secondChain = await f.issue(imported.pkcs8);
    const renewal = await edge.issuance(grant);
    assert(renewal);
    // A newer issue can appear before the old response is applied.
    paused = true;
    const journal = new Journal(await f.homeDB(), LINK_SUPPORTED);
    const errors: unknown[] = [];
    worker = startHomeLinkWorker({
      client,
      journal,
      apply: () => Promise.resolve(false),
      failed: (error) => errors.push(error),
      limits: { maxItems: 100, maxBytes: 10000 },
      notify: 'poll',
      pollseconds: 0.05,
      reconnectmaxseconds: 1,
      exchangeTls: (profile, signal) => home.reconcile(client, profile, signal),
    });
    const until = async (caseOf: () => Promise<boolean>) => {
      const timeout = AbortSignal.timeout(5000);
      while (!await caseOf()) {
        timeout.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const deadline = AbortSignal.timeout(5000);
    const fail = Promise.withResolvers<never>();
    const timeout = () =>
      fail.reject(errors[0] ?? new Error('TLS validation not reached'));
    deadline.addEventListener('abort', timeout, { once: true });
    await Promise.race([validating.promise, fail.promise]).finally(() => {
      deadline.removeEventListener('abort', timeout);
    });
    const stream = { source: 'home', incarnation: id, stream: 'control' };
    const record = await journal.append(nodeId, {
      ...stream,
      type: 'control',
      version: 1,
      operationId: 'during-tls-validation',
      payload: {},
    });
    await until(async () =>
      (await f.facadeJournal().heads('home', 'in', stream)).received.hash ===
        record.hash
    );
    const second = await edge.publish(grant, renewal, secondChain);
    assertEquals(second.issue, first.issue + 1);
    paused = false;
    f.cut(); // Lose the response after the facade processed the first ACK.
    resume.resolve();
    await until(async () =>
      (await edge.status(id))?.acknowledged === second.issue
    );
    assertEquals(errors.length, 1);
    assert(
      ['TLS_BAD_MATERIAL', 'LINK_UNAVAILABLE'].includes(
        (errors[0] as { code: string }).code,
      ),
    );
    await worker.close();
    worker = undefined;
    await f.reopen();
    assertEquals(
      (await (await f.homeOwner()).status(id))?.installed,
      second.issue,
    );
    assertEquals(
      (await (await f.owner()).status(id))?.acknowledged,
      second.issue,
    );
  } finally {
    resume.resolve();
    await worker?.close();
    await f.close();
  }
});

Deno.test('retirement during certificate validation blocks install and issuance; reopen refuses unsafe or missing private material', async () => {
  const validating = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const f = await fixture({
    beforeHomeValidation: async () => {
      validating.resolve();
      await resume.promise;
    },
  });
  try {
    await f.enroll();
    const home = await f.homeOwner();
    const edge = await f.owner();
    const client = await f.client();
    const grant = await f.activeGrant();
    await client.hello();
    await home.reconcile(client, profile);
    const issued = await edge.issuance(grant);
    assert(issued);
    const loc = `${f.tls.dir}/facade/managed-tls`;
    const key = `${loc}/key-${issued.key.digest}`;
    const metadata = await Deno.lstat(key);
    assertEquals(metadata.mode! & 0o777, 0o600);
    assertEquals((await Deno.lstat(loc)).mode! & 0o777, 0o700);
    assertEquals(sha(await Deno.readFile(key)), issued.key.digest);
    assertEquals(
      sha(
        await Deno.readFile(
          `${f.tls.dir}/home/managed-tls/key-${issued.key.digest}`,
        ),
      ),
      issued.key.digest,
    );
    await Deno.rename(key, key + '.saved');
    await Deno.symlink(key + '.saved', key);
    await assertRejects(
      () => edge.issuance(grant),
      Error,
      'managed TLS material missing or unsafe',
    );
    await Deno.remove(key);
    await Deno.rename(key + '.saved', key);
    const chain = await f.issue(issued.pkcs8);
    await assertRejects(
      () => edge.publish(grant, issued, { ...chain, leaf: f.tls.facade.cert }),
      Error,
      'invalid managed TLS exchange',
    );
    assertEquals(
      await (await f.facadeDB()).query('SELECT issue FROM facade_tls_issues'),
      [],
    );
    await edge.publish(grant, issued, chain);
    await f.reopen();
    await Deno.chmod(key, 0o644);
    await assertRejects(
      () => f.owner(),
      Error,
      'managed TLS material missing or unsafe',
    );
    await Deno.chmod(key, 0o600);
    await f.reopen();
    const resumedHome = await f.homeOwner();
    const resumedClient = await f.client();
    await resumedClient.hello();
    const applying = resumedHome.reconcile(
      resumedClient,
      profile,
      AbortSignal.timeout(5000),
    );
    const refused = assertRejects(
      () => applying,
      Error,
      'managed TLS binding is not active',
    );
    try {
      await Promise.race([validating.promise, applying]);
      await f.revoke();
    } finally {
      resume.resolve();
      await refused;
    }
    assertEquals(
      await (await f.homeDB()).query('SELECT issue FROM facade_tls_issues'),
      [],
    );
    const resumedEdge = await f.owner();
    await assertRejects(
      () => resumedEdge.publish(grant, issued, chain),
      Error,
      'managed TLS binding is not active',
    );
  } finally {
    resume.resolve();
    await f.close();
  }
});

Deno.test('TLS transfer refuses wrong authority, disabled capability, conflicting or malformed material, and stale generations', async () => {
  const f = await fixture();
  const disabled = await fixture({ disabled: true });
  try {
    const offer = await offerOf(1);
    const refusal = async (
      target: LinkClient,
      status: number,
      body: Record<string, unknown> | string,
    ) => {
      const response = await target.fetch(route, {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      assertEquals(response.status, status);
      assert(!(await response.text()).includes(offer.pkcs8));
    };
    const request = {
      ...f.envelope,
      required: [...LINK_CAPABILITIES, capability],
      profile,
      offer,
    };
    await f.accept();
    await refusal(f.wire, 403, request);
    const binding = await f.enroll();
    const complete = { ...request, binding };
    await f.cutUpload(JSON.stringify(complete));
    assertEquals(
      await (await f.facadeDB()).query(
        'SELECT generation FROM facade_tls_keys',
      ),
      [],
    );
    const untrustedHome = new LinkClient(f.tls.wrong, f.origins);
    await refusal(untrustedHome, 403, complete);
    await assertRejects(() =>
      new LinkClient(f.tls.home, { ...f.origins, pin: f.tls.wrongPin }).fetch(
        route,
        {
          method: 'POST',
          body: JSON.stringify(complete),
        },
      )
    );
    await refusal(f.wire, 403, { ...complete, source: 'wrong' });
    await refusal(f.wire, 409, { ...complete, required: LINK_CAPABILITIES });
    await refusal(f.wire, 403, {
      ...complete,
      binding: { ...binding, revision: binding.revision + 1 },
    });
    await refusal(f.wire, 403, {
      ...complete,
      profile: { ...profile, environment: 'staging' },
    });
    await refusal(f.wire, 400, { ...complete, unexpected: offer.pkcs8 });
    await refusal(f.wire, 400, {
      ...complete,
      offer: { ...offer, digest: '0'.repeat(64) },
    });
    await refusal(f.wire, 413, ' '.repeat(65537));
    const admitted = await f.wire.fetch(route, {
      method: 'POST',
      body: JSON.stringify(complete),
    });
    assertEquals(admitted.status, 200);
    const receipt = (await admitted.json()).keyReceipt;
    await refusal(f.wire, 409, { ...complete, offer: await offerOf(1) });
    const newer = await offerOf(2);
    const next = await f.wire.fetch(route, {
      method: 'POST',
      body: JSON.stringify({ ...complete, offer: newer }),
    });
    assertEquals(next.status, 200);
    assertEquals((await next.json()).keyReceipt.keyId, newer.keyId);
    await refusal(f.wire, 409, complete);
    await f.revoke();
    await refusal(f.wire, 403, { ...complete, offer: newer });
    assertEquals(receipt.keyId, offer.keyId);

    const disabledBinding = await disabled.enroll();
    const client = await disabled.client();
    assertEquals((await client.hello()).incoming, []);
    await refusal(disabled.wire, 409, {
      ...complete,
      ...disabled.envelope,
      required: complete.required,
      binding: disabledBinding,
    });
  } finally {
    await disabled.close();
    await f.close();
  }
});
