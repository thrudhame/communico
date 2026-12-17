import { assert, assertEquals, assertRejects } from '@std/assert';
import { canonicalJson } from '#engine/canonical.ts';
import { createHash } from 'node:crypto';
import { exportAccountAuth } from '#engine/facade/accounts.ts';
import {
  EMPTY_CUT,
  LinkError,
  type LinkRecord,
  recordHash,
  requireRoamingDeviceSelection,
  ROAMING_INBOX_CAPABILITY,
  roamingStream,
  type Stream,
  streamOf,
} from '#engine/facade/protocol.ts';
import {
  ReplicaCutPending,
  ReplicaReadiness,
} from '#engine/facade/readiness.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import { JournalReconciler } from '#engine/facade/worker.ts';
import { issueToken, lookupToken } from '#engine/tenant/auth.ts';
import { upsertDevice } from '#engine/tenant/devices.ts';
import {
  limits,
  nodeId,
  type pair,
  server,
  withPair,
} from './support/roaming-pair.ts';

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

const cutOfRecord = ({ sequence, hash }: LinkRecord) => ({ sequence, hash });

Deno.test('device selection is required only for v3 intake', async function deviceSelectionPolicy() {
  const binding = { source: 'home', incarnation: 'pairing' };
  const v3 = { ...binding, stream: roamingStream('@alice:logical.test', 1, 3) };
  const unavailable = await assertRejects(
    () => requireRoamingDeviceSelection(v3, () => undefined),
    LinkError,
  );
  assertEquals([unavailable.code, unavailable.status], [
    'LINK_ROAMING_NOT_SELECTED',
    503,
  ]);
  await requireRoamingDeviceSelection(v3, () => true);
  await requireRoamingDeviceSelection(
    { ...binding, stream: roamingStream('@alice:logical.test', 1, 2) },
    function unexpectedSelectionCheck() {
      throw new Error('v2 intake must not consult device selection');
    },
  );
});

for (const sender of ['home', 'facade'] as const) {
  Deno.test(`v3 reader support does not admit an unselected receiver: ${sender}`, async function checkDeviceSelection() {
    await withPair(async function deviceSelectionFixture(f) {
      await f.selectAccount();
      const homeSelected = new Set(sender === 'home' ? ['alice'] : []);
      const edgeSelected = new Set(sender === 'facade' ? ['alice'] : []);
      const home = new RoamingCuts(f.home, f.tenant, f.hp, undefined, {
        pairing: f.pairing,
        selected: homeSelected,
        devices: true,
      });
      const edge = new RoamingCuts(
        f.facade,
        await f.facadeTenant(),
        f.fp,
        f.node,
        { pairing: f.pairing, selected: edgeSelected, devices: true },
      );
      const name = roamingStream(`@alice:${server}`, f.revision, 3);
      f.selectDeviceReceiver(function edgeReady(stream) {
        return edge.deviceSelection(f.pairing, f.revision, stream);
      });
      const outgoing = sender === 'home' ? f.hj : f.fj;
      const source = sender === 'home' ? home : edge;
      const peer = sender === 'home' ? nodeId : 'home';
      const receiver = sender === 'home' ? f.fj : f.hj;
      const binding = {
        source: sender === 'home' ? 'home' : nodeId,
        incarnation: sender === 'home' ? f.pairing : f.node.incarnation,
        stream: name,
      };
      await source.pin(f.pairing, 'alice');
      await source.publish(f.pairing);
      const [record] = (await outgoing.page(peer, 'out', binding, 0, limits))
        .records;
      assert(record);
      const ordinary = await f.hj.append(nodeId, {
        source: 'home',
        incarnation: f.pairing,
        stream: 'selection-control',
        type: 'control',
        version: 1,
        operationId: 'selection-control',
        payload: {},
      });
      const failures: unknown[] = [];
      const options = {
        journal: f.hj,
        client: f.client,
        limits,
        apply: (stream: Stream) => home.apply(f.hj, stream, f.pairing),
        verifyRoaming: (records: readonly LinkRecord[]) =>
          home.verify(f.pairing, records),
        roamingDeviceSelection: function homeReady(stream: Stream) {
          return home.deviceSelection(f.pairing, f.revision, stream);
        },
        failed: (error: unknown) => failures.push(error),
      };
      const worker = new JournalReconciler(options);
      assertEquals((await worker.reconcile()).roamingDevices, true);
      await worker.drain();
      assertEquals(
        (await f.fj.heads('home', 'in', ordinary)).received,
        cutOfRecord(ordinary),
      );
      assertEquals(
        (await receiver.heads(binding.source, 'in', binding)).received,
        EMPTY_CUT,
      );
      assertEquals(
        failures.map((failure) => {
          assert(failure instanceof LinkError);
          return [failure.status, failure.code];
        }),
        [[503, 'LINK_ROAMING_NOT_SELECTED']],
      );
      failures.length = 0;
      homeSelected.add('alice');
      edgeSelected.add('alice');
      await worker.reconcile();
      await worker.drain();
      if (sender === 'home') {
        assert(await edge.apply(f.fj, binding, f.pairing));
        await worker.reconcile();
        await worker.drain();
      }
      assertEquals(failures, []);
      assertEquals(
        (await receiver.heads(binding.source, 'in', binding)).applied,
        cutOfRecord(record),
      );
      assertEquals(
        (await outgoing.acknowledged(peer, binding)).applied,
        cutOfRecord(record),
      );
    });
  });
}

Deno.test('a withdrawn v1 account retains its prefix without blocking an unrelated v2 cut', async function withdrawnAccountPublication() {
  await withPair(async (f) => {
    await f.selectAccount();
    await exportAccountAuth(f.home, f.tenant, f.hp, f.pairing, 'bob', false);
    const cuts = new RoamingCuts(f.home, f.tenant, f.hp, undefined, {
      pairing: f.pairing,
      selected: new Set(['bob']),
    });
    assertEquals(await cuts.pin(f.pairing, 'alice'), 1);
    await upsertDevice(f.tenant, 'alice', 'first', 'First');
    assertEquals(await cuts.pin(f.pairing, 'alice'), 2);
    assertEquals(await cuts.pin(f.pairing, 'bob'), 1);
    const home = await f.home.server();
    const scope = `auth:@alice:${server}`;
    const [selection] = await home.query(
      'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
      [nodeId, f.pairing, scope],
    );
    assert(selection);
    await home.execute(
      'DELETE FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
      [nodeId, f.pairing, scope],
    );
    async function page(localpart: string, version: number) {
      const stream = {
        source: 'home',
        incarnation: f.pairing,
        stream: roamingStream(`@${localpart}:${server}`, f.revision, version),
      };
      return (await f.hj.page(nodeId, 'out', stream, 0, limits)).records;
    }
    await cuts.publish(f.pairing);
    assertEquals((await page('bob', 2)).map((record) => record.sequence), [
      1,
    ]);
    assertEquals(await page('alice', 1), []);

    await home.execute(
      'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,?)',
      [nodeId, f.pairing, scope, selection.source_cut],
    );
    await cuts.publish(f.pairing);
    const restored = await page('alice', 1);
    assertEquals(restored.map((record) => record.sequence), [1, 2]);
    assertEquals(restored[1].previous, restored[0].hash);
    assertEquals((await page('bob', 2)).map((record) => record.sequence), [
      1,
    ]);
  });
});

Deno.test('inbox review: worker retains v5 facts for a v4 facade and still sends negotiated work', async () => {
  await withPair(async (f) => {
    const inbox = {
      source: 'home',
      incarnation: f.pairing,
      stream: `roaming:v5:${f.revision}:@alice:${server}`,
    };
    const unrelated = { ...inbox, stream: 'unrelated' };
    await f.hj.append(nodeId, {
      ...inbox,
      ...ROAMING_INBOX_CAPABILITY,
      operationId: 'pending inbox',
      payload: {},
    });
    const legacy = await f.hj.append(nodeId, {
      ...unrelated,
      type: 'control',
      version: 1,
      operationId: 'unrelated',
      payload: {},
    });
    const failures: unknown[] = [];
    const worker = new JournalReconciler({
      journal: f.hj,
      client: f.client,
      limits,
      apply: () => Promise.resolve(false),
      failed: (error) => failures.push(error),
    });
    const hello = await worker.reconcile();
    await worker.drain();
    assertEquals(hello.roamingKeys, true);
    assertEquals(Reflect.get(hello, 'roamingInbox'), undefined);
    assertEquals(failures, []);
    assertEquals((await f.fj.heads('home', 'in', inbox)).received, EMPTY_CUT);
    assertEquals(
      (await f.fj.heads('home', 'in', unrelated)).received,
      cutOfRecord(legacy),
    );
    await f.resume(false);
    assertEquals(
      Reflect.get(await (await f.connect()).hello(), 'roamingInbox'),
      true,
    );
  }, 'v4-facade');
});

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
    const wakes: ReturnType<typeof streamOf>[][] = [];
    function recordWake(streams: readonly ReturnType<typeof streamOf>[]) {
      wakes.push([...streams]);
    }
    assert(await f.homeCuts.publish(f.pairing, recordWake));
    assertEquals(await f.homeCuts.publish(f.pairing, recordWake), false);
    const page = await roamingPage(f);
    const [bootstrap, suffix] = page.records;
    assertEquals(page.records.length, 2);
    assertEquals(wakes, [[streamOf(bootstrap)]]);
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
