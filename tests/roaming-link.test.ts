import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { canonicalJson } from '#engine/canonical.ts';
import { createHash } from 'node:crypto';
import {
  AccountSnapshots,
  exportAccountAuth,
} from '#engine/facade/accounts.ts';
import { AuthLinkHealth } from '#engine/facade/auth.ts';
import { openJournalClient } from '#engine/facade/client.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import { enrollLink, linkHandler } from '#engine/facade/link.ts';
import { exportOwnerControl, OwnerControls } from '#engine/facade/ownership.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import {
  EMPTY_CUT,
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  type LinkRecord,
  recordHash,
  streamOf,
} from '#engine/facade/protocol.ts';
import {
  ReplicaCutPending,
  ReplicaReadiness,
} from '#engine/facade/readiness.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import {
  activateRestoreAuthor,
  RestoreAuthorProof,
} from '#engine/facade/restore-author.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { JournalReconciler } from '#engine/facade/worker.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { issueToken, lookupToken } from '#engine/tenant/auth.ts';
import { upsertDevice } from '#engine/tenant/devices.ts';
import { facadeTls } from './support/facade-tls.ts';

const server = 'logical.test';
const nodeId = 'edge_a';
const limits = { maxItems: 100, maxBytes: 100000 };

const oldManifest = LINK_SUPPORTED.filter(({ type }) => type !== 'roaming');
type Skew = 'legacy-home' | 'legacy-facade';

async function withPair<T>(
  test: (fixture: Awaited<ReturnType<typeof pair>>) => Promise<T>,
  skew?: Skew,
) {
  const fixture = await pair(skew);
  try {
    return await test(fixture);
  } finally {
    await fixture.close();
  }
}

async function pair(initialSkew?: Skew) {
  const tls = await facadeTls();
  const open = (side: string) =>
    openStore({
      dir: tls.dir + '/' + side,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  const home = await open('home');
  let facade = await open('facade');
  const tenant = await openTenant(home, server, { create: true });
  const node = await initializeNode(await facade.server(), server, nodeId);
  const hp = new Pairings(
    await home.server(),
    tenant.signer(),
    tenant.publicB64,
    tls.homePin,
  );
  const facadePairings = async () =>
    new Pairings(
      await facade.server(),
      node.signer(),
      node.publicKey,
      tls.facadePin,
      node,
    );
  let fp = await facadePairings();
  let skew = initialSkew;
  // Gate may load the exact pre-feature wire module from a separate archive,
  // while ordinary suite runs use the same fixture with legacy readers.
  const legacyRoot = Deno.env.get('TEST_ROAMING_LEGACY_ROOT');
  const legacy = async <T>(name: string, modern: T): Promise<T> =>
    legacyRoot
      ? (await import(`${legacyRoot}/api/engine/facade/${name}.ts`))[
        name === 'client' ? 'openJournalClient' : 'linkHandler'
      ]
      : modern;
  const legacyLink = await legacy('link', linkHandler);
  const legacyClient = await legacy('client', openJournalClient);
  const facadeJournal = async () =>
    new Journal(
      await facade.server(),
      skew === 'legacy-facade' ? oldManifest : LINK_SUPPORTED,
    );
  let fj = await facadeJournal();
  const hj = new Journal(await home.server(), LINK_SUPPORTED);
  const authHealth = new AuthLinkHealth({ notify: 'poll', pollseconds: 60 });
  const handler = () =>
    (skew === 'legacy-facade' ? legacyLink : linkHandler)({
      server,
      node: nodeId,
      incarnation: node.incarnation,
      journal: fj,
      limits,
      pairings: () => Promise.resolve(fp),
      reconciling: () => {
        const observe = authHealth.reconciliation();
        return (pairing, heads, generation) =>
          observe(pairing, heads, undefined, generation);
      },
    });
  let handle = handler();
  const listen = (port: number) =>
    startLinkTransport({
      hostname: '127.0.0.1',
      port,
      tls: tls.facade,
      authorize: (pin) => fp.allowsHome(pin),
      handle: (request, pin) => handle(request, pin),
    });
  let transport = await listen(0);
  const port = Number(new URL(transport.url).port);
  let connected = true;
  try {
    const bundle = await hp.create({
      node: nodeId,
      url: transport.url,
      facadePin: tls.facadePin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await fp.accept(bundle);
    await enrollLink(hp, bundle.id, tls.home, bundle.secret);
    const connect = () =>
      (skew === 'legacy-home' ? legacyClient : openJournalClient)(
        hp,
        bundle.id,
        tls.home,
        skew === 'legacy-home' ? oldManifest : LINK_SUPPORTED,
      );
    const homeCuts = new RoamingCuts(home, tenant, hp);
    const facadeTenant = () => enrolledTenant(facade, fp, server, nodeId);
    return {
      client: await connect(),
      connect,
      home,
      hj,
      homeCuts,
      tenant,
      pairing: bundle.id,
      revision: (await fp.active()).body.revision,
      async activateRestore() {
        const proof = await RestoreAuthorProof.sign(
          await fp.active(),
          'e'.repeat(32),
          node,
        );
        await (await facade.server()).tx((conn) =>
          activateRestoreAuthor(conn, proof)
        );
        await (await facade.tenant(server)).tx((conn) =>
          activateRestoreAuthor(conn, proof)
        );
        return proof;
      },
      async refreshAccount(
        client: Awaited<ReturnType<typeof connect>>,
        proof: RestoreAuthorProof,
      ) {
        const generation = proof.signed.body;
        await (await home.tenant(server)).tx((conn) =>
          activateRestoreAuthor(conn, proof)
        );
        const control = await exportOwnerControl(home, tenant, hp, bundle.id);
        await client.push(
          control,
          [control],
          EMPTY_CUT,
          undefined,
          undefined,
          generation,
        );
        const owners = new OwnerControls(
          await facade.server(),
          await facade.tenant(server),
          fp,
          node,
        );
        assert(await owners.apply(fj, control));
        const auth = await exportAccountAuth(
          home,
          tenant,
          hp,
          bundle.id,
          'alice',
          false,
        );
        await client.push(
          auth,
          [auth],
          EMPTY_CUT,
          undefined,
          undefined,
          generation,
        );
        assert(
          await new AccountSnapshots(facade, await facadeTenant(), fp, owners)
            .apply(fj, auth),
        );
      },
      get facade() {
        return facade;
      },
      get fj() {
        return fj;
      },
      async facadeCuts() {
        return new RoamingCuts(facade, await facadeTenant(), fp, node);
      },
      async cut() {
        await transport.close();
        connected = false;
      },
      async resume(restart: boolean, nextSkew?: Skew) {
        skew = nextSkew;
        if (restart) {
          await facade.close();
          facade = await open('facade');
          fp = await facadePairings();
        }
        fj = await facadeJournal();
        handle = handler();
        if (!connected) {
          transport = await listen(port);
          connected = true;
        }
      },
      async selectAccount() {
        await tenant.tx(async (tx) => {
          await tx.users.insert('alice', 'Alice');
          await tx.users.insert('bob', 'Bob');
        });
        const ft = await facadeTenant();
        const control = await exportOwnerControl(home, tenant, hp, bundle.id);
        const client = await connect();
        await client.push(control, [control], EMPTY_CUT);
        const owners = new OwnerControls(
          await facade.server(),
          await facade.tenant(server),
          fp,
          node,
        );
        assert(await owners.apply(fj, control));
        const account = await exportAccountAuth(
          home,
          tenant,
          hp,
          bundle.id,
          'alice',
          false,
        );
        await client.push(account, [account], EMPTY_CUT);
        assert(
          await new AccountSnapshots(facade, ft, fp, owners).apply(fj, account),
        );
      },
      async close() {
        if (connected) await transport.close();
        await home.close();
        await facade.close();
        await tls.close();
      },
    };
  } catch (error) {
    await transport.close();
    await home.close();
    await facade.close();
    await tls.close();
    throw error;
  }
}

Deno.test('roaming peer negotiates a separate record family over an authenticated link', async () => {
  await withPair(async ({ client }) => {
    const hello = await client.hello();
    assert(
      Reflect.get(hello, 'roaming') === true,
      'the authenticated pair did not negotiate the roaming reader',
    );
    assertEquals(hello.incoming, []);
    assertEquals(hello.outgoing, []);
  });
});

Deno.test('auth reconciliation validates mixed-generation heads by record family', () => {
  const health = new AuthLinkHealth({ notify: 'poll', pollseconds: 60 });
  const auth = {
    source: 'home',
    incarnation: 'replacement',
    stream: `auth:@alice:${server}`,
    head: { sequence: 1, hash: 'a'.repeat(64) },
  };
  const roaming = {
    ...auth,
    incarnation: 'enrolled',
    stream: `roaming:v1:2:@alice:${server}`,
  };
  const observe = health.reconciliation();
  for (
    const invalid of [
      [auth, { ...roaming, incarnation: 'replacement' }],
      [{ ...auth, incarnation: 'enrolled' }, roaming],
      [auth, roaming, roaming],
    ]
  ) {
    assertEquals(
      assertThrows(
        () => observe('enrolled', invalid, 1000, 'replacement'),
        LinkError,
      ).code,
      'LINK_IDENTITY_MISMATCH',
    );
  }
  observe('enrolled', [auth, roaming], 1000, 'replacement');
  assert(health.ready('enrolled', auth.stream, auth.head, 1000, 'replacement'));
  assertEquals(
    health.ready('enrolled', roaming.stream, roaming.head, 1000, 'replacement'),
    false,
  );
});

Deno.test('restore epoch fences a continued roaming chain without renumbering it', async () => {
  await withPair(async (f) => {
    await f.selectAccount();
    await upsertDevice(f.tenant, 'first', 'alice', 'First');
    await issueToken(f.tenant, 'alice', 'first');
    assertEquals(await f.homeCuts.pin(f.pairing, 'alice'), 1);
    assert(await f.homeCuts.publish(f.pairing));
    const [first] = (await roamingPage(f)).records;
    const stream = streamOf(first);
    await f.client.push(stream, [first], EMPTY_CUT);
    assert(await (await f.facadeCuts()).apply(f.fj, stream, f.pairing));
    const replacement = await f.activateRestore();
    const hello = await f.client.hello();
    assertEquals(
      hello.restore?.incarnation,
      replacement.signed.body.incarnation,
    );
    assertEquals(hello.roaming, true);
    assertEquals(
      hello.incoming.find((head) => head.stream === stream.stream)?.incarnation,
      f.pairing,
    );
    await f.refreshAccount(f.client, replacement);
    await issueToken(f.tenant, 'alice', 'first');
    assertEquals(await f.homeCuts.pin(f.pairing, 'alice'), 2);
    assert(await f.homeCuts.publish(f.pairing));
    const second = (await roamingPage(f)).records[1];
    // The stream is unchanged, so the rejection must be the epoch fence.
    const refused = await assertRejects(
      () => f.client.push(stream, [second], cutOfRecord(first)),
      LinkError,
    );
    assertEquals(refused.code, 'LINK_CAPABILITY_MISMATCH');
    assertEquals(
      (await assertRejects(
        () =>
          f.client.push(
            stream,
            [second],
            cutOfRecord(first),
            undefined,
            cutOfRecord(second),
            { ...replacement.signed.body, epoch: '0'.repeat(32) },
          ),
        LinkError,
      )).code,
      'LINK_DIVERGED',
    );
    assertEquals(
      (await f.fj.heads('home', 'in', stream)).received,
      cutOfRecord(first),
    );
    await f.client.push(
      stream,
      [second],
      cutOfRecord(first),
      undefined,
      cutOfRecord(second),
      hello.restore,
    );
    assert(await (await f.facadeCuts()).apply(f.fj, stream, f.pairing));
    assertEquals(
      (await f.fj.heads('home', 'in', stream)).applied,
      cutOfRecord(second),
    );
  });
});

Deno.test('restored facade publishes its enrolled roaming chain over the active epoch', async () => {
  await withPair(async (f) => {
    await f.selectAccount();
    assertEquals(await (await f.facadeCuts()).pin(f.pairing, 'alice'), 1);
    const replacement = await f.activateRestore();
    await f.client.hello();
    await f.refreshAccount(f.client, replacement);
    assert(await (await f.facadeCuts()).publish(f.pairing));
    const hello = await f.client.hello();
    const first = hello.outgoing.find((head) =>
      head.stream.startsWith('roaming:')
    );
    assert(first);
    assertEquals(
      first.incarnation,
      replacement.signed.body.enrolledIncarnation,
    );
    const [record] =
      (await f.client.pull(first, 0, undefined, hello.restore)).records;
    assertEquals(record.sequence, 1);
    await assertRejects(
      () =>
        f.fj.append('home', {
          ...record,
          incarnation: replacement.signed.body.incarnation,
          operationId: 'wrong-roaming-generation',
        }),
      LinkError,
      'facade journal incarnation is sealed',
    );
    await assertRejects(
      () =>
        f.fj.append('home', {
          ...streamOf(record),
          stream: 'ordinary',
          operationId: 'wrong-ordinary-generation',
          type: 'control',
          version: 1,
          payload: {},
        }),
      LinkError,
      'facade journal incarnation is sealed',
    );
    await f.homeCuts.verify(f.pairing, [record]);
    await f.hj.receive(nodeId, [record]);
    assert(await f.homeCuts.apply(f.hj, first, f.pairing));
    assertEquals(
      (await f.hj.heads(nodeId, 'in', first)).applied,
      cutOfRecord(record),
    );
  });
});

const cutOfRecord = ({ sequence, hash }: LinkRecord) => ({ sequence, hash });

async function roamingPage(f: Awaited<ReturnType<typeof pair>>) {
  const stream = {
    source: 'home',
    incarnation: f.pairing,
    stream: `roaming:v1:${f.revision}:@alice:${server}`,
  };
  return await f.hj.page(nodeId, 'out', stream, 0, limits);
}

for (const skew of ['legacy-home', 'legacy-facade'] as const) {
  Deno.test(`roaming mixed readers preserve legacy work and cursor: ${skew}`, async () => {
    await withPair(async (f) => {
      await f.selectAccount();
      assertEquals((await f.client.hello()).roaming, undefined);
      await f.homeCuts.pin(f.pairing, 'alice');
      await f.homeCuts.publish(f.pairing);
      if (skew === 'legacy-home') {
        const facade = await f.facadeCuts();
        await facade.pin(f.pairing, 'alice');
        await facade.publish(f.pairing);
      }
      const legacy = {
        source: 'home',
        incarnation: f.pairing,
        stream: 'unrelated',
      };
      const send = async (id: string) => {
        const record = await f.hj.append(nodeId, {
          ...legacy,
          operationId: id,
          type: 'control',
          version: 1,
          payload: {},
        });
        const held = await f.hj.acknowledged(nodeId, legacy);
        await f.client.push(legacy, [record], held.applied);
        const result = { id };
        await f.fj.complete('home', legacy, record, result);
        const next = await f.client.push(legacy, [], held.applied);
        await f.hj.ack(
          nodeId,
          legacy,
          next.received,
          next.applied,
          next.results,
        );
        return cutOfRecord(record);
      };
      const initial = await send('one');
      const [roaming] = (await roamingPage(f)).records;
      assert(roaming);
      assertEquals(
        (await f.fj.heads('home', 'in', roaming)).received,
        EMPTY_CUT,
      );
      const failures: unknown[] = [];
      const reconciler = new JournalReconciler({
        journal: f.hj,
        client: f.client,
        limits,
        apply: (stream) => f.homeCuts.apply(f.hj, stream, f.pairing),
        verifyRoaming: (records) => f.homeCuts.verify(f.pairing, records),
        failed: (error) => failures.push(error),
      });
      assert(
        !(await reconciler.reconcile()).outgoing.some(({ stream }) =>
          stream.startsWith('roaming:')
        ),
      );
      await reconciler.drain();
      assertEquals(failures, []);
      assertEquals((await f.hj.acknowledged(nodeId, legacy)).applied, initial);
      const suffix = await send('two');
      await f.resume(false);
      const current = await f.connect();
      assert((await current.hello()).roaming);
      assertEquals((await f.hj.acknowledged(nodeId, legacy)).applied, suffix);
      // Retained work becomes visible and usable only on a compatible hello.
      const pushed = await current.push(roaming, [roaming], EMPTY_CUT);
      assertEquals(pushed.received, cutOfRecord(roaming));
      assert(await (await f.facadeCuts()).apply(f.fj, roaming, f.pairing));
      const apply = new JournalReconciler({
        journal: f.hj,
        client: current,
        limits,
        apply: (stream) => f.homeCuts.apply(f.hj, stream, f.pairing),
        verifyRoaming: (records) => f.homeCuts.verify(f.pairing, records),
        failed: (error) => failures.push(error),
      });
      await apply.reconcile();
      await apply.drain();
      assertEquals(failures, []);
      assertEquals(
        (await f.hj.acknowledged(nodeId, roaming)).applied,
        cutOfRecord(roaming),
      );
      if (skew === 'legacy-home') {
        const [reverse] = (await current.hello()).outgoing;
        assertEquals(
          (await f.hj.heads(nodeId, 'in', reverse)).applied,
          reverse.received,
        );
        await f.resume(false, 'legacy-home');
        const downgraded = await f.connect();
        const incompatible = await downgraded.hello();
        assertEquals(incompatible.roaming, undefined);
        assertEquals(incompatible.outgoing, []);
        await assertRejects(() => downgraded.pull(reverse, 0), Error);
        assertEquals(
          (await f.hj.heads(nodeId, 'in', reverse)).applied,
          reverse.received,
        );
        await f.resume(false);
        const recovered = await (await f.connect()).hello();
        assert(recovered.roaming);
        assertEquals(recovered.exportAcks[0].applied, reverse.received);
      }
      if (Deno.env.get('TEST_ROAMING_LEGACY_ROOT')) {
        await f.resume(false, 'legacy-facade');
        const oldListener = await f.connect();
        const rolledBack = await oldListener.hello();
        assertEquals(rolledBack.roaming, undefined);
        assertEquals(
          rolledBack.incoming.some(({ stream }) =>
            stream.startsWith('roaming:')
          ),
          false,
        );
        await send('post-rollback');
        assertEquals(
          (await f.fj.heads('home', 'in', roaming)).applied,
          cutOfRecord(roaming),
        );
      }
    }, skew);
  });
}

Deno.test('pinned roaming bootstrap and suffix attest only the exact applied cut after loss and reopen', async () => {
  await withPair(async (f) => {
    // Existing owner-local sessions are captured by digest, never bearer or
    // verifier. The two captures straddle real token issuance.
    await f.selectAccount();
    await assertRejects(
      () => f.homeCuts.pin(f.pairing, 'bob'),
      LinkError,
      'account not selected',
    );
    await upsertDevice(f.tenant, 'first', 'alice', 'First');
    const before = await issueToken(f.tenant, 'alice', 'first', 2200000000000);
    assertEquals(await f.homeCuts.pin(f.pairing, 'alice'), 1);
    const after = await issueToken(f.tenant, 'alice', 'first');
    assertEquals(await f.homeCuts.pin(f.pairing, 'alice'), 2);
    assertEquals(await f.homeCuts.pin(f.pairing, 'alice'), 2);
    assert(await f.homeCuts.publish(f.pairing));
    assertEquals(await f.homeCuts.publish(f.pairing), false);
    const page = await roamingPage(f);
    const [bootstrap, suffix] = page.records;
    assertEquals(page.records.length, 2);
    const retained = (record: LinkRecord) =>
      Reflect.get(Reflect.get(record.payload as object, 'body'), 'state');
    const digests = (record: LinkRecord) =>
      retained(record).sessions.map(({ digest }: { digest: string }) => digest)
        .sort();
    const hash = (value: string) =>
      createHash('sha256').update(value).digest('hex');
    assertEquals(digests(bootstrap), [hash(before)]);
    assertEquals(digests(suffix), [hash(before), hash(after)].sort());
    assertEquals(retained(bootstrap).sessions[0].expires, 2200000000000);
    assert(
      !canonicalJson(page).includes(before) &&
        !canonicalJson(page).includes(after),
    );
    const stream = streamOf(bootstrap),
      firstCut = cutOfRecord(bootstrap),
      suffixCut = cutOfRecord(suffix);
    const signed = bootstrap.payload as {
      body: Record<string, unknown>;
      signature: string;
    };
    const { hash: _hash, ...input } = bootstrap;
    const changed = (patch: Partial<typeof input>) => {
      const body = { ...input, ...patch };
      return { ...body, hash: recordHash(body) };
    };
    for (
      const invalid of [
        changed({ payload: { ...signed, signature: 'invalid-signature' } }),
        changed({
          payload: {
            ...signed,
            body: { ...signed.body, pairing: 'wrong-grant' },
          },
        }),
        changed({
          payload: {
            ...signed,
            body: { ...signed.body, grantRevision: f.revision + 1 },
          },
        }),
        changed({ type: 'unknown-roaming-record' }),
        changed({ version: 2 }),
      ]
    ) {
      await assertRejects(
        () => f.client.push(stream, [invalid], EMPTY_CUT),
        LinkError,
      );
      assertEquals(
        (await f.fj.heads('home', 'in', stream)).received,
        EMPTY_CUT,
      );
    }

    const received = await f.client.push(
      stream,
      [bootstrap],
      EMPTY_CUT,
      undefined,
      suffixCut,
    );
    assertEquals(received.received, firstCut);
    assertEquals(received.applied, EMPTY_CUT);
    let online = true;
    const loss = new Set<() => void>();
    const readiness = new ReplicaReadiness({
      canDeliver: () => online,
      onDeliveryLoss: (_, wake) => {
        loss.add(wake);
        return () => void loss.delete(wake);
      },
    });
    try {
      let facade = await f.facadeCuts();
      const signal = AbortSignal.timeout(15000);
      const checking = Promise.withResolvers<void>();
      const waiting = readiness.wait(async (observe) => {
        try {
          return await facade.applied(
            f.fj,
            'home',
            'in',
            stream,
            f.pairing,
            firstCut,
            bootstrap.hash,
            observe,
          );
        } finally {
          checking.resolve();
        }
      }, signal);
      const missing = readiness.wait(
        (observe) =>
          facade.applied(
            f.fj,
            'home',
            'in',
            stream,
            f.pairing,
            suffixCut,
            bootstrap.hash,
            observe,
          ),
        signal,
      );
      const unavailable = assertRejects(() => missing, ReplicaCutPending);
      await checking.promise;
      await f.cut(); // Actual socket is gone before the first apply.
      online = false;
      for (const wake of loss) wake();
      assertEquals((await unavailable).status, 503);
      assert(await facade.apply(f.fj, stream, f.pairing));
      readiness.applied(f.pairing, stream.stream);
      assertEquals(await waiting, firstCut);
      // The sender never saw an applied ACK. Reopen independently and repeat
      // the page as a head comparison would after losing both notices/ACKs.
      await f.resume(true);
      facade = await f.facadeCuts();
      const current = await f.connect();
      const replay = await current.push(
        stream,
        page.records,
        EMPTY_CUT,
        undefined,
        suffixCut,
      );
      assertEquals(replay.received, suffixCut);
      assertEquals(replay.applied, firstCut);
      assert(await facade.apply(f.fj, stream, f.pairing));
      assertEquals(await facade.apply(f.fj, stream, f.pairing), false);
      const confirmed = await current.push(
        stream,
        [],
        EMPTY_CUT,
        undefined,
        suffixCut,
      );
      await f.hj.ack(
        nodeId,
        stream,
        confirmed.received,
        confirmed.applied,
        confirmed.results,
      );
      assertEquals(
        await f.homeCuts.applied(
          f.hj,
          nodeId,
          'out',
          stream,
          f.pairing,
          suffixCut,
          bootstrap.hash,
          () => {},
        ),
        suffixCut,
      );
      assertEquals(
        await facade.applied(
          f.fj,
          'home',
          'in',
          stream,
          f.pairing,
          suffixCut,
          bootstrap.hash,
          () => {},
        ),
        suffixCut,
      );
      await assertRejects(
        () =>
          facade.applied(
            f.fj,
            'home',
            'in',
            stream,
            f.pairing,
            suffixCut,
            suffix.hash,
            () => {},
          ),
        LinkError,
        'requested bootstrap',
      );
      const db = await f.facade.tenant(server);
      assertEquals(
        await db.query(
          'SELECT sequence,record_hash FROM roaming_link_cuts ORDER BY sequence',
        ),
        [
          { sequence: 1, record_hash: bootstrap.hash },
          { sequence: 2, record_hash: suffix.hash },
        ],
      );
      assertEquals(
        (await current.hello()).incoming.find((entry) =>
          entry.stream === stream.stream
        )?.applied,
        suffixCut,
      );
      assert(await lookupToken(f.tenant, after));
      assertEquals(await db.query('SELECT token FROM access_tokens'), []);
    } finally {
      readiness.close();
    }
  });
});

Deno.test('roaming capture keeps access digests within its exact device inventory', async () => {
  await withPair(async (f) => {
    await f.selectAccount();
    const db = await f.home.tenant(server);
    const bearer = await issueToken(f.tenant, 'alice', 'foreign-device');
    const heldDigest = createHash('sha256').update(bearer).digest('hex');
    // Model a retained session bound to a device whose authority fact came
    // from the peer. It is not eligible for this source-owned inventory.
    await db.execute(
      'UPDATE authority_facts SET node=? WHERE id=(SELECT device_incarnation FROM session_authority WHERE hash=?)',
      [nodeId, heldDigest],
    );
    const eligible = await issueToken(f.tenant, 'alice', 'local-device');
    assertEquals(await f.homeCuts.pin(f.pairing, 'alice'), 1);
    await f.homeCuts.publish(f.pairing);
    const { records } = await roamingPage(f);
    const payload = canonicalJson(records[0].payload);
    assert(!payload.includes(heldDigest));
    assert(
      payload.includes(createHash('sha256').update(eligible).digest('hex')),
    );
  });
});

Deno.test('an exact committed roaming receipt completes despite a later ownership fence', async () => {
  await withPair(async (f) => {
    await f.selectAccount();
    await f.homeCuts.pin(f.pairing, 'alice');
    await issueToken(f.tenant, 'alice', 'later-device');
    await f.homeCuts.pin(f.pairing, 'alice');
    await f.homeCuts.publish(f.pairing);
    const { records } = await roamingPage(f);
    const [first, suffix] = records;
    await f.client.push(first, records, EMPTY_CUT);
    const owner = await f.facadeCuts();
    const journal = f.fj;
    const complete = journal.complete.bind(journal);
    journal.complete = () =>
      Promise.reject(new Error('fixture held journal completion'));
    try {
      await assertRejects(
        () => owner.apply(journal, first, f.pairing),
        Error,
        'fixture held journal completion',
      );
    } finally {
      journal.complete = complete;
    }
    await (await f.facade.server()).execute(
      'DELETE FROM facade_owner_activation WHERE pairing=?',
      [f.pairing],
    );
    assert(await owner.apply(journal, first, f.pairing));
    await assertRejects(
      () => owner.apply(journal, suffix, f.pairing),
      LinkError,
      'awaits ownership control',
    );
    assertEquals(
      (await journal.heads('home', 'in', first)).applied,
      cutOfRecord(first),
    );
  });
});
