import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  authenticateTransaction,
  replayResult,
  stageAdmission,
} from '#engine/commons/admission.ts';
import { CommonsError } from '#engine/commons/errors.ts';
import { createSignedJob, signedJobDigest } from '#engine/commons/job.ts';
import {
  boundedBytes,
  configuration,
  text,
  validatePublication,
} from '#root/commons/protocol.ts';
import { CommonsObject, Delivery } from '#root/commons/object.ts';
import { enrolledCertificate, route } from '#root/commons/router.ts';
import type { Bindings, Config } from '#root/commons/runtime.ts';
import { CommonsStore, retryDelay } from '#root/commons/store.ts';
import { canonicalJson } from '#engine/canonical-json.ts';
import { sha256 } from '#engine/commons/job.ts';
import {
  COMMONS_NOW,
  commonsFixture,
  commonsRequest,
} from './fixtures/commons.ts';
import { testStorage } from './integration/commons/storage.ts';

export function testBindings(): Bindings {
  return {
    COMMONS: {
      idFromName: (name) => name,
      get() {
        return {
          fetch: () => Promise.resolve(Response.json({ internal: true })),
        };
      },
    },
    SERVER: 'b.test',
    FEDERATION_HOST: 'federation.b.test',
    PRIVATE_HOST: 'link.b.test',
    HOME_PIN: 'a'.repeat(64),
    GENERATION: 'pair-1',
    MAX_TRANSACTION_BYTES: '1048576',
    MAX_PRIVATE_BYTES: '8388608',
    MAX_OBLIGATION_BYTES: '6291456',
    MAX_RESPONSE_BYTES: '65536',
    MAX_STORED_BYTES: '67108864',
  };
}
function setup(config: Config = configuration(testBindings())) {
  const platform = testStorage();
  const store = new CommonsStore(platform.storage, config);
  return { platform, store };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => resolve = r);
  return { promise, resolve };
}
async function staged() {
  const fixture = await commonsFixture();
  const input = await commonsRequest(fixture);
  const auth = await authenticateTransaction(
    fixture.context,
    input.txnId,
    input.request,
  );
  const obligation = await stageAdmission(auth);
  const publication = {
    revision: fixture.context.revision,
    home: fixture.context.peers[0],
    peers: fixture.context.peers,
    rooms: fixture.context.rooms,
    routes: [{ server: 'b.test', host: 'federation.b.test' }],
  };
  return { fixture, input, auth, obligation, publication };
}
async function jobs() {
  const fixture = await commonsFixture();
  const make = async (destination: string, txnId: string) => {
    const job = await createSignedJob(fixture.signer, {
      destination,
      txnId,
      body: JSON.stringify({
        origin: fixture.remote.name,
        origin_server_ts: COMMONS_NOW,
        pdus: [],
        edus: [],
      }),
    });
    return { job, digest: await signedJobDigest(job) };
  };
  return { make, fixture };
}

Deno.test('Commons production mTLS metadata and public routing fail closed', async () => {
  const env = testBindings();
  const config = configuration(env);
  const longIdentity = 'x'.repeat(2048);
  assertEquals(text(longIdentity), longIdentity);
  const good = {
    certPresented: '1',
    certVerified: 'SUCCESS',
    certRevoked: '0',
    certFingerprintSHA256: config.pin,
  };
  assert(enrolledCertificate(config, good));
  for (
    const bad of [
      undefined,
      { ...good, certPresented: '0' },
      { ...good, certVerified: 'NONE' },
      { ...good, certVerified: 'FAILED:bad' },
      { ...good, certRevoked: '1' },
      { ...good, certFingerprintSHA256: '' },
      { ...good, certFingerprintSHA256: 'b'.repeat(64) },
    ]
  ) assertEquals(enrolledCertificate(config, bad), false);
  for (const hostname of ['b.test', 'federation.b.test']) {
    const result = await route(
      new Request(
        'https://' + hostname + '/_communico/commons/v1/status',
        { method: 'POST', body: '{}', headers: { 'x-lab-hop': 'spoof' } },
      ),
      env,
      () => true,
    );
    assertEquals(result.status, 403);
  }
  assertThrows(
    () => configuration({ ...env, PRIVATE_HOST: env.SERVER }),
    CommonsError,
  );
  const discovery = await route(
    new Request(
      'https://b.test/.well-known/matrix/server',
    ),
    env,
    () => false,
  );
  assertEquals(await discovery.json(), { 'm.server': 'federation.b.test:443' });
  let captured: Request | undefined;
  env.COMMONS = {
    idFromName(name) {
      assertEquals(name, 'b.test');
      return name;
    },
    get() {
      return {
        fetch(request) {
          captured = request;
          return Promise.resolve(Response.json({ pdus: {} }));
        },
      };
    },
  };
  await route(
    new Request(
      'https://federation.b.test/_matrix/federation/v1/send/x%2fy?q=1',
      {
        method: 'PUT',
        body: '{}',
        headers: {
          'x-commons-operation': 'status',
          'x-commons-generation': 'evil',
        },
      },
    ),
    env,
    () => false,
  );
  assertEquals(captured!.headers.get('x-commons-operation'), 'admit');
  assertEquals(
    captured!.headers.get('x-commons-target'),
    '/_matrix/federation/v1/send/x%2fy?q=1',
  );
  assertEquals(captured!.headers.get('x-commons-generation'), 'pair-1');
});

Deno.test('Commons bounds streaming reads with missing and false Content-Length', async () => {
  for (const length of [null, '1', '9000']) {
    const headers = new Headers();
    if (length !== null) headers.set('content-length', length);
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(900));
          controller.enqueue(new Uint8Array(900));
          controller.close();
        },
      }),
      { headers },
    );
    await assertRejects(() => boundedBytes(response, 1024), CommonsError);
  }
  assertEquals(
    await boundedBytes(new Response('abc'), 1024),
    new TextEncoder().encode('abc'),
  );
});

Deno.test('Commons preserves bare signed query delimiters and uses URL authority without Host', async () => {
  const env = testBindings();
  let target = '';
  env.COMMONS = {
    idFromName: (name) => name,
    get: () => ({
      fetch(request) {
        target = request.headers.get('x-commons-target')!;
        return Promise.resolve(Response.json({ pdus: {} }));
      },
    }),
  };
  const request = new Request(
    'https://federation.b.test/_matrix/federation/v1/send/bare?',
    {
      method: 'PUT',
      body: '{}',
    },
  );
  assertEquals(request.headers.has('host'), false);
  assert(request.url.endsWith('?'));
  assertEquals((await route(request, env, () => false)).status, 200);
  assertEquals(target, '/_matrix/federation/v1/send/bare?');
});

Deno.test('Commons authenticated GET status publishes exact budgets and canonical publication identity', async () => {
  const { publication } = await staged();
  const env = testBindings();
  const platform = testStorage();
  try {
    const object = new CommonsObject({
      storage: platform.storage,
      blockConcurrencyWhile: (run) => run(),
    }, env);
    object.store.tx(() => object.store.publish(publication));
    env.COMMONS = {
      idFromName: (name) => name,
      get: () => ({ fetch: (request) => object.fetch(request) }),
    };
    const request = new Request(
      'https://link.b.test/_communico/commons/v1/status',
      {
        headers: { 'x-commons-generation': env.GENERATION },
      },
    );
    assertEquals(request.headers.has('host'), false);
    const response = await route(request, env, () => true);
    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(body.budgets, configuration(env).limits);
    assertEquals(body.publication, {
      revision: publication.revision,
      digest: await sha256(canonicalJson(publication)),
    });
    assertEquals(
      (await route(
        new Request(request.url, {
          headers: { 'x-commons-generation': 'old' },
        }),
        env,
        () => true,
      )).status,
      400,
    );
    assertEquals((await route(request, env, () => false)).status, 403);
  } finally {
    platform.close();
  }
});

Deno.test('Commons admission commit rechecks only consumed request, event and room evidence', async () => {
  const fixture = await commonsFixture();
  fixture.context.peers = [
    { ...fixture.context.peers[0], until: COMMONS_NOW + 1000 },
    {
      ...fixture.context.peers[0],
      server: 'unrelated.test',
      until: COMMONS_NOW - 1,
    },
  ];
  fixture.context.rooms = [
    { ...fixture.context.rooms[0], until: COMMONS_NOW + 500 },
    {
      ...fixture.context.rooms[0],
      roomId: '!unrelated:x.test',
      until: COMMONS_NOW - 1,
    },
  ];
  const input = await commonsRequest(fixture);
  const auth = await authenticateTransaction(
    fixture.context,
    input.txnId,
    input.request,
  );
  assertEquals(auth.freshUntil, COMMONS_NOW + 1000);
  const obligation = await stageAdmission(auth);
  assertEquals(auth.freshUntil, COMMONS_NOW + 500);
  const { store, platform } = setup();
  const publication = {
    revision: fixture.context.revision,
    home: { ...fixture.context.peers[0], until: COMMONS_NOW - 1 },
    peers: fixture.context.peers,
    rooms: fixture.context.rooms,
    routes: [],
  };
  try {
    store.tx(() => store.publish(publication));
    store.tx(() =>
      store.saveAdmission(
        obligation,
        publication,
        COMMONS_NOW + 250,
        auth.freshUntil,
      )
    );
    assertEquals(store.counter('incoming-sequence'), 1);
    const later = structuredClone(obligation);
    later.identity.txnId = 'used-evidence-expired';
    assertThrows(
      () =>
        store.tx(() =>
          store.saveAdmission(
            later,
            publication,
            COMMONS_NOW + 501,
            auth.freshUntil,
          )
        ),
      CommonsError,
    );
    assertEquals(store.counter('incoming-sequence'), 1);
  } finally {
    platform.close();
  }
});

Deno.test('Commons reserves Matrix reply, obligation wrapper and private result before custody', async () => {
  const { publication, obligation, auth } = await staged();
  const env = {
    ...testBindings(),
    MAX_RESPONSE_BYTES: '1024',
  };
  const { store, platform } = setup(configuration(env));
  try {
    store.tx(() => store.publish(publication));
    const oversizedReply = structuredClone(obligation);
    oversizedReply.result.body.pdus.$bad = { error: 'x'.repeat(2000) };
    assertThrows(
      () =>
        store.tx(() =>
          store.saveAdmission(
            oversizedReply,
            publication,
            COMMONS_NOW,
            auth.freshUntil,
          )
        ),
      CommonsError,
    );
    assertEquals(store.counter('incoming-sequence'), 0);
    assertEquals(store.run('SELECT * FROM incoming'), []);
  } finally {
    platform.close();
  }
  const long = setup(configuration({
    ...env,
    GENERATION: 'g'.repeat(14000),
    MAX_PRIVATE_BYTES: '16384',
    MAX_OBLIGATION_BYTES: '8192',
  }));
  try {
    long.store.tx(() => long.store.publish(publication));
    assertThrows(
      () =>
        long.store.tx(() =>
          long.store.saveAdmission(
            obligation,
            publication,
            COMMONS_NOW,
            auth.freshUntil,
          )
        ),
      CommonsError,
    );
    assertEquals(long.store.counter('incoming-sequence'), 0);
  } finally {
    long.platform.close();
  }
  const small = setup(configuration({
    ...testBindings(),
    MAX_PRIVATE_BYTES: '8192',
    MAX_OBLIGATION_BYTES: '4096',
    MAX_RESPONSE_BYTES: '8192',
  }));
  try {
    const { make } = await jobs();
    const job = await make('b.test', 'must-be-readable');
    const delivery = new Delivery(
      small.store,
      () => Promise.resolve(Response.json({ pdus: {} })),
    );
    await assertRejects(
      () => delivery.submit(job.job, job.digest),
      CommonsError,
    );
    assertEquals(small.store.job(job.job.destination, job.job.txnId), null);
    assertEquals(small.platform.alarm(), null);
  } finally {
    small.platform.close();
  }
});

Deno.test('Commons leases use an indexed exact head and reject stale generations', async () => {
  const { store, platform } = setup();
  try {
    const { make } = await jobs();
    const job = await make('b.test', 'indexed');
    store.tx(() => store.submit(job.job, job.digest, COMMONS_NOW));
    const head = store.heads()[0];
    platform.failSql(
      'SELECT o.* FROM heads h JOIN outgoing o ON o.seq=h.seq ORDER BY',
    );
    const leased = store.tx(() => store.lease(head, COMMONS_NOW, 1000));
    assertEquals(leased!.generation, 1);
    assertEquals(store.dueHeads(COMMONS_NOW), []);
    assertEquals(store.dueHeads(COMMONS_NOW + 1000), [leased]);
    assertEquals(
      store.tx(() => store.lease(head, COMMONS_NOW + 1001, 1000)),
      null,
    );
  } finally {
    platform.close();
  }
});

Deno.test('Commons key endpoint serves only the current unexpired Home-signed document', async () => {
  const fixture = await commonsFixture();
  const platform = testStorage();
  const env = { ...testBindings(), SERVER: 'a.test' };
  let now = COMMONS_NOW;
  try {
    const object = new CommonsObject(
      {
        storage: platform.storage,
        blockConcurrencyWhile: (run) => run(),
      },
      env,
      undefined,
      () => now,
    );
    const publication = {
      revision: 1,
      home: fixture.context.peers[0],
      peers: [],
      rooms: [],
      routes: [],
    };
    object.store.tx(() => object.store.publish(publication));
    const request = () =>
      new Request('https://commons.internal/', {
        method: 'POST',
        headers: {
          'x-commons-generation': env.GENERATION,
          'x-commons-operation': 'key',
        },
      });
    const good = await object.fetch(request());
    assertEquals(good.status, 200);
    assertEquals(await good.json(), fixture.doc);
    object.store.tx(() =>
      object.store.publish({
        ...publication,
        revision: 2,
        home: { ...publication.home, until: now - 1 },
      })
    );
    assertEquals((await object.fetch(request())).status, 503);
    object.store.tx(() =>
      object.store.publish({
        ...publication,
        revision: 3,
        home: { ...publication.home, until: fixture.doc.valid_until_ts + 1000 },
      })
    );
    now = fixture.doc.valid_until_ts + 1;
    assertEquals((await object.fetch(request())).status, 503);
  } finally {
    platform.close();
  }
});

Deno.test('Commons validates Home publication and revision replay, rollback, pairing binding', async () => {
  const { fixture, publication } = await staged();
  const config = {
    ...configuration(testBindings()),
    server: fixture.remote.name,
  };
  const { store, platform } = setup(config);
  try {
    const valid = await validatePublication(publication, config, COMMONS_NOW);
    store.tx(() => store.publish(valid));
    store.tx(() => store.publish(valid));
    assertEquals(store.publication(), valid);
    assertThrows(
      () =>
        store.tx(() =>
          store.publish({ ...valid, revision: valid.revision - 1 })
        ),
      CommonsError,
    );
    assertThrows(
      () => store.tx(() => store.publish({ ...valid, rooms: [] })),
      CommonsError,
    );
    for (
      const badHost of [
        '127.0.0.1',
        'https://peer.test',
        'peer.test:443',
        'peer.test/path',
        'peer.test?x',
        'user@peer.test',
      ]
    ) {
      await assertRejects(() =>
        validatePublication(
          {
            ...publication,
            routes: [{ server: 'b.test', host: badHost }],
          },
          config,
          COMMONS_NOW,
        ), CommonsError);
    }
    await assertRejects(() =>
      validatePublication(
        {
          ...publication,
          peers: [publication.peers[0], publication.peers[0]],
        },
        config,
        COMMONS_NOW,
      ), CommonsError);
    assertThrows(
      () =>
        new CommonsStore(platform.storage, {
          ...config,
          generation: 'new-pair',
        }),
      CommonsError,
    );
  } finally {
    platform.close();
  }
});

Deno.test('Commons chunks binary payloads across UTF-8 boundaries and enforces recoverable budget', () => {
  const { store, platform } = setup();
  try {
    const value = { content: 'x'.repeat(1024 * 1024 - 13) + '😀end' };
    store.tx(() => store.writePayload('test', value, 2 * 1024 * 1024));
    assertEquals(store.readPayload('test'), value);
    assertEquals(
      store.run('SELECT part FROM pieces WHERE owner=?', 'test').length,
      2,
    );
    const used = store.counter('payload-bytes');
    assertThrows(
      () => store.tx(() => store.writePayload('test', value, 1024)),
      CommonsError,
    );
    assertEquals(store.counter('payload-bytes'), used);
    assertEquals(store.readPayload('test'), value);
    store.tx(() => store.deletePayload('test'));
    assertEquals(store.counter('payload-bytes'), 0);
  } finally {
    platform.close();
  }
});

Deno.test('Commons atomically stages, retains replay after ACK, and never skips a concurrent arrival', async () => {
  const { store, platform } = setup();
  const { publication, obligation, auth } = await staged();
  try {
    store.tx(() => store.publish(publication));
    platform.failSql('INSERT INTO incoming');
    assertThrows(() =>
      store.tx(() =>
        store.saveAdmission(
          obligation,
          publication,
          COMMONS_NOW,
          auth.freshUntil,
        )
      )
    );
    assertEquals(store.counter('incoming-sequence'), 0);
    assertEquals(store.run('SELECT * FROM obligations'), []);
    platform.failSql('');
    store.tx(() =>
      store.saveAdmission(obligation, publication, COMMONS_NOW, auth.freshUntil)
    );
    assertEquals(store.tx(() => store.pull()), {
      generation: 'pair-1',
      completed: 0,
      items: [{ position: 1, obligation }],
    });
    const second = structuredClone(obligation);
    second.identity.txnId = 'concurrent';
    store.tx(() =>
      store.saveAdmission(second, publication, COMMONS_NOW, auth.freshUntil)
    );
    assertThrows(() => store.tx(() => store.acknowledge(2)), CommonsError);
    store.tx(() => store.acknowledge(1));
    store.tx(() => store.acknowledge(1));
    assertEquals(
      replayResult(auth, store.admission(auth.identity)),
      obligation.result,
    );
    assertEquals(store.run('SELECT pos FROM obligations'), [{ pos: 2 }]);
    store.tx(() => store.pull());
    store.tx(() => store.acknowledge(2));
    const third = structuredClone(obligation);
    third.identity.txnId = 'after-empty';
    store.tx(() =>
      store.saveAdmission(third, publication, COMMONS_NOW, auth.freshUntil)
    );
    assertEquals(store.run('SELECT pos FROM obligations'), [{ pos: 3 }]);
    const conflict = structuredClone(obligation);
    conflict.identity.replayHash = 'different';
    assertThrows(
      () =>
        store.tx(() =>
          store.saveAdmission(
            conflict,
            publication,
            COMMONS_NOW,
            auth.freshUntil,
          )
        ),
      CommonsError,
    );
    const changed = { ...publication, revision: publication.revision + 1 };
    store.tx(() => store.publish(changed));
    const fourth = structuredClone(obligation);
    fourth.identity.txnId = 'old-cut';
    assertThrows(
      () =>
        store.tx(() =>
          store.saveAdmission(fourth, publication, COMMONS_NOW, auth.freshUntil)
        ),
      CommonsError,
    );
    assertThrows(
      () =>
        store.tx(() =>
          store.saveAdmission(
            fourth,
            changed,
            COMMONS_NOW + 8 * 86400_000,
            auth.freshUntil,
          )
        ),
      CommonsError,
    );
  } finally {
    platform.close();
  }
});

Deno.test('Commons durable destination heads order transactions but not independent peers; settlement tombstones', async () => {
  const { store, platform } = setup();
  const { make, fixture } = await jobs();
  const one = await make('b.test', 'one');
  const two = await make('b.test', 'two');
  const other = await make('c.test', 'other');
  const held = deferred<Response>();
  const started = deferred<void>();
  const seen: string[] = [];
  let now = COMMONS_NOW;
  const delivery = new Delivery(store, function transport(job) {
    seen.push(job.txnId);
    if (job.txnId === 'one') {
      started.resolve();
      return held.promise;
    }
    return Promise.resolve(Response.json({ pdus: {} }));
  }, () => now);
  try {
    store.tx(() =>
      store.publish({
        revision: 1,
        home: fixture.context.peers[0],
        peers: [],
        rooms: [],
        routes: ['b.test', 'c.test'].map((server) => ({
          server,
          host: 'fed.' + server,
        })),
      })
    );
    await delivery.submit(one.job, one.digest);
    await delivery.submit(two.job, two.digest);
    await delivery.submit(other.job, other.digest);
    assertThrows(
      () => store.tx(() => store.settle('b.test', 'one', one.digest)),
      CommonsError,
    );
    await assertRejects(() => delivery.submit(one.job, 'wrong'), CommonsError);
    platform.fire();
    const work = delivery.wake();
    await started.promise;
    // Let the independent handler finish while the first response is withheld.
    await delivery.serialized(() => Promise.resolve());
    await delivery.serialized(() => Promise.resolve());
    assertEquals(seen, ['one', 'other']);
    held.resolve(Response.json({ pdus: {} }));
    await work;
    assertEquals(store.job('c.test', 'other')!.state, 'answered');
    assertEquals(store.job('b.test', 'two')!.state, 'pending');
    now++;
    platform.fire();
    await delivery.wake();
    assertEquals(seen, ['one', 'other', 'two']);
    assertEquals(platform.alarm(), null);
    store.tx(() => store.settle('b.test', 'one', one.digest));
    store.tx(() => store.settle('b.test', 'one', one.digest));
    await delivery.submit(one.job, one.digest);
    assertEquals(store.job('b.test', 'one')!.state, 'settled');
    assertEquals(platform.alarm(), null);
    assertEquals(retryDelay(100), 3600_000);
  } finally {
    platform.close();
  }
});

Deno.test('Commons stale attempts cannot overwrite a replacement; permanent refusal blocks the next ID', async () => {
  const { store, platform } = setup();
  const { make, fixture } = await jobs();
  const one = await make('b.test', 'one');
  const two = await make('b.test', 'two');
  const old = deferred<Response>();
  const started = deferred<void>();
  let now = COMMONS_NOW;
  let calls = 0;
  const delivery = new Delivery(
    store,
    function transport() {
      if (++calls === 1) {
        started.resolve();
        return old.promise;
      }
      return Promise.resolve(Response.json({ pdus: {} }));
    },
    () => now,
    100,
  );
  try {
    store.tx(() =>
      store.publish({
        revision: 1,
        home: fixture.context.peers[0],
        peers: [],
        rooms: [],
        routes: [{ server: 'b.test', host: 'fed.b.test' }],
      })
    );
    await delivery.submit(one.job, one.digest);
    platform.fire();
    const work = delivery.wake();
    await started.promise;
    assert(
      platform.alarm() !== null,
      'in-flight request covered by durable wake',
    );
    now += 101;
    platform.fire();
    await delivery.wake();
    old.resolve(new Response('refused', { status: 403 }));
    await work;
    assertEquals(store.job('b.test', 'one')!.state, 'answered');
    assertEquals(store.job('b.test', 'one')!.generation, 2);
    await delivery.submit(two.job, two.digest);
    const refusal = new Delivery(
      store,
      () => Promise.resolve(new Response('no', { status: 403 })),
      () => now,
    );
    platform.fire();
    await refusal.wake();
    assertEquals(store.job('b.test', 'two')!.state, 'refused');
    const three = await make('b.test', 'three');
    await delivery.submit(three.job, three.digest);
    platform.fire();
    await delivery.wake();
    assertEquals(store.job('b.test', 'three')!.generation, 0);
    assertEquals(platform.alarm(), null);
  } finally {
    platform.close();
  }
});

Deno.test('Commons uncertain alarm arming repairs on duplicate custody and serialized cleanup cannot erase a racing submit', async () => {
  const { store, platform } = setup();
  const { make } = await jobs();
  const one = await make('b.test', 'one');
  const delivery = new Delivery(
    store,
    () => Promise.resolve(Response.json({ pdus: {} })),
    () => COMMONS_NOW,
  );
  try {
    platform.failAlarm(true);
    await assertRejects(() => delivery.submit(one.job, one.digest));
    assertEquals(store.job('b.test', 'one')!.state, 'pending');
    platform.failAlarm(false);
    await delivery.submit(one.job, one.digest);
    assert(platform.alarm() !== null);
    const head = store.heads()[0];
    const lease = store.tx(() => store.lease(head, COMMONS_NOW, 100))!;
    store.tx(() =>
      store.finish(lease, {
        kind: 'answered',
        result: { status: 200, body: { pdus: {} } },
      }, COMMONS_NOW)
    );
    const deleting = deferred<void>();
    const deleted = deferred<void>();
    platform.onDelete(() => {
      deleting.resolve();
      return deleted.promise;
    });
    const cleanup = delivery.reconcile();
    await deleting.promise;
    const two = await make('b.test', 'two');
    const submission = delivery.submit(two.job, two.digest);
    deleted.resolve();
    await Promise.all([cleanup, submission]);
    assert(platform.alarm() !== null);
    assertEquals(store.heads()[0].txn, 'two');
  } finally {
    platform.close();
  }
});

Deno.test('Commons transient and ambiguous answers retry exact bytes, and infrastructure failures escape wake', async () => {
  const { store, platform } = setup();
  const { make, fixture } = await jobs();
  const one = await make('b.test', 'one');
  let now = COMMONS_NOW;
  let call = 0;
  const observed: string[] = [];
  const delivery = new Delivery(store, (job) => {
    observed.push(JSON.stringify(job));
    const responses = [
      new Response(null, { status: 408 }),
      new Response(null, { status: 429 }),
      new Response(null, { status: 502 }),
      new Response('not Matrix JSON', { status: 200 }),
      Response.json({ pdus: {} }),
    ];
    return Promise.resolve(responses[call++]);
  }, () => now);
  try {
    store.tx(() =>
      store.publish({
        revision: 1,
        home: fixture.context.peers[0],
        peers: [],
        rooms: [],
        routes: [{ server: 'b.test', host: 'fed.b.test' }],
      })
    );
    await delivery.submit(one.job, one.digest);
    for (let attempt = 0; attempt < 5; attempt++) {
      platform.fire();
      await delivery.wake();
      const row = store.job('b.test', 'one')!;
      assertEquals(row.state, attempt === 4 ? 'answered' : 'pending');
      now = row.due;
    }
    assertEquals(new Set(observed).size, 1);
    const two = await make('b.test', 'two');
    await delivery.submit(two.job, two.digest);
    platform.fire();
    platform.failSql("UPDATE outgoing SET state='attempt'");
    await assertRejects(() => delivery.wake());
    assertEquals(store.job('b.test', 'two')!.state, 'pending');
    platform.failSql('');
    await delivery.reconcile();
    assert(platform.alarm() !== null);
  } finally {
    platform.close();
  }
});

Deno.test('Commons refusal disposition precedes oversized or failing body reads and cancellation', async () => {
  const { make, fixture } = await jobs();
  for (
    const kind of [
      'short',
      'oversized',
      'failing',
      'cancel-fails',
      'cancel-held',
      'retry',
      'malformed',
    ]
  ) {
    const { store, platform } = setup();
    const one = await make('b.test', kind);
    const delivery = new Delivery(store, () => {
      if (kind === 'short') {
        return Promise.resolve(new Response('no', { status: 403 }));
      }
      if (kind === 'oversized' || kind === 'retry') {
        return Promise.resolve(
          new Response('x'.repeat(65537), {
            status: kind === 'retry' ? 429 : 403,
          }),
        );
      }
      if (kind === 'malformed') {
        return Promise.resolve(new Response('bad JSON'));
      }
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              if (kind === 'failing') {
                controller.error(new Error('body failed'));
              }
            },
            cancel() {
              if (kind === 'cancel-fails') {
                return Promise.reject(new Error('cancel failed'));
              }
              if (kind === 'cancel-held') return new Promise<void>(() => {});
            },
          }),
          { status: 403 },
        ),
      );
    }, () => COMMONS_NOW);
    try {
      store.tx(() =>
        store.publish({
          revision: 1,
          home: fixture.context.peers[0],
          peers: [],
          rooms: [],
          routes: [{ server: 'b.test', host: 'fed.b.test' }],
        })
      );
      await delivery.submit(one.job, one.digest);
      platform.fire();
      await delivery.wake();
      const row = store.job('b.test', kind)!;
      const retryable = kind === 'retry' || kind === 'malformed';
      assertEquals(row.state, retryable ? 'pending' : 'refused', kind);
      assertEquals(
        JSON.parse(row.result!).status,
        kind === 'malformed' ? null : retryable ? 429 : 403,
      );
      assertEquals(platform.alarm() === null, !retryable);
    } finally {
      platform.close();
    }
  }
});

Deno.test('Commons private resume releases only the exact refused head and repairs duplicate alarms', async () => {
  const { make, fixture } = await jobs();
  const env = { ...testBindings(), SERVER: fixture.remote.name };
  const platform = testStorage();
  const seen: string[] = [];
  let now = COMMONS_NOW;
  let peer = 403;
  const held = deferred<Response>();
  const started = deferred<void>();
  let hold = false;
  let work: Promise<void> | undefined;
  function object() {
    return new CommonsObject(
      {
        storage: platform.storage,
        blockConcurrencyWhile: (run) => run(),
      },
      env,
      (job) => {
        seen.push(job.txnId);
        if (hold && job.txnId === 'one') {
          started.resolve();
          return held.promise;
        }
        return Promise.resolve(
          job.txnId === 'one'
            ? new Response(peer === 200 ? '{"pdus":{}}' : 'no', {
              status: peer,
            })
            : Response.json({ pdus: {} }),
        );
      },
      () => now,
    );
  }
  let worker = object();
  env.COMMONS = {
    idFromName: (name) => name,
    get: () => ({ fetch: (request) => worker.fetch(request) }),
  };
  const one = await make('b.test', 'one');
  const two = await make('b.test', 'two');
  const other = await make('c.test', 'other');
  const identity = {
    destination: 'b.test',
    txnId: 'one',
    digest: one.digest,
  };
  async function call(
    operation: string,
    fields: Record<string, unknown>,
    allowed = true,
  ) {
    return await route(
      new Request(
        'https://link.b.test/_communico/commons/v1/' + operation,
        {
          method: 'POST',
          body: JSON.stringify({ generation: env.GENERATION, ...fields }),
        },
      ),
      env,
      () => allowed,
    );
  }
  try {
    worker.store.tx(() =>
      worker.store.publish({
        revision: 1,
        home: fixture.context.peers[0],
        peers: [],
        rooms: [],
        routes: ['b.test', 'c.test'].map((server) => ({
          server,
          host: 'fed.' + server,
        })),
      })
    );
    await worker.delivery.submit(one.job, one.digest);
    await worker.delivery.submit(two.job, two.digest);
    await worker.delivery.submit(other.job, other.digest);
    platform.fire();
    await worker.alarm();
    const lease = worker.store.job('b.test', 'one')!;
    const refused = await (await call('result', identity)).json();
    assertEquals(refused.state, 'refused');
    assertEquals(refused.attempt, 1);
    assertEquals(worker.store.job('c.test', 'other')!.state, 'answered');
    assertEquals(worker.store.job('b.test', 'two')!.generation, 0);
    assertEquals(platform.alarm(), null);

    for (
      const attempt of [
        undefined,
        null,
        0,
        -1,
        1.5,
        '1',
        Number.MAX_SAFE_INTEGER + 1,
        2,
      ]
    ) {
      assertEquals(
        (await call('resume', { ...identity, attempt })).status,
        400,
      );
    }
    assertEquals(
      (await call('resume', { ...identity, txnId: 'unknown', attempt: 1 }))
        .status,
      400,
    );
    assertEquals(
      (await call('resume', { ...identity, digest: 'wrong', attempt: 1 }))
        .status,
      400,
    );
    assertEquals(
      (await call('resume', { ...identity, generation: 'old', attempt: 1 }))
        .status,
      400,
    );
    assertEquals(
      (await call('resume', { ...identity, attempt: 1 }, false)).status,
      403,
    );
    await worker.delivery.submit(one.job, one.digest);
    await worker.delivery.reconcile();
    worker = object();
    await worker.alarm();
    assertEquals(seen, ['one', 'other']);
    assertEquals(platform.alarm(), null);

    platform.failAlarm(true);
    assertEquals(
      (await call('resume', { ...identity, attempt: 1 })).status,
      503,
    );
    assertEquals(worker.store.job('b.test', 'one')!.state, 'pending');
    assertEquals(worker.store.job('b.test', 'one')!.generation, 1);
    worker.store.tx(() =>
      worker.store.finish(
        { ...lease, state: 'attempt' },
        { kind: 'answered', result: { status: 200, body: { pdus: {} } } },
        now,
      )
    );
    assertEquals(worker.store.job('b.test', 'one')!.state, 'pending');
    platform.failAlarm(false);
    assertEquals(
      (await call('resume', { ...identity, attempt: 1 })).status,
      200,
    );
    assert(platform.alarm() !== null);
    assertEquals(
      worker.store.run('SELECT due FROM heads WHERE destination=?', 'b.test'),
      [{ due: now }],
    );
    assertEquals(worker.store.job('b.test', 'one')!.result, null);

    hold = true;
    platform.fire();
    work = worker.alarm();
    await started.promise;
    worker.store.tx(() =>
      worker.store.finish(
        { ...lease, state: 'attempt' },
        { kind: 'answered', result: { status: 200, body: { pdus: {} } } },
        now,
      )
    );
    assertEquals(worker.store.job('b.test', 'one')!.state, 'attempt');
    assertEquals(
      (await call('resume', { ...identity, attempt: 1 })).status,
      200,
    );
    held.resolve(new Response('no again', { status: 403 }));
    await work;
    hold = false;
    assertEquals((await (await call('result', identity)).json()).attempt, 2);
    const secondRefusal = worker.store.job('b.test', 'one');
    await call('resume', { ...identity, attempt: 1 });
    assertEquals(worker.store.job('b.test', 'one'), secondRefusal);
    assertEquals(platform.alarm(), null);
    assertEquals(worker.store.job('b.test', 'two')!.generation, 0);
    peer = 200;
    const release = await call('resume', { ...identity, attempt: 2 });
    assertEquals((await release.json()).state, 'pending');
    platform.fire();
    await worker.alarm();
    assertEquals(worker.store.job('b.test', 'one')!.state, 'answered');
    assertEquals(worker.store.job('b.test', 'two')!.generation, 0);
    assertEquals(seen, ['one', 'other', 'one', 'one']);
    now++;
    platform.fire();
    await worker.alarm();
    assertEquals(seen, ['one', 'other', 'one', 'one', 'two']);
    assertEquals((await call('settle', identity)).status, 200);
    assertEquals(
      worker.store.run(
        'SELECT * FROM pieces WHERE owner=?',
        'out:' + lease.seq,
      ),
      [],
    );
    for (const attempt of [1, 2, 3]) {
      const delayed = await call('resume', { ...identity, attempt });
      assertEquals(delayed.status, 200);
      assertEquals((await delayed.json()).state, 'settled');
    }
    assertEquals(platform.alarm(), null);
  } finally {
    held.resolve(Response.json({ pdus: {} }));
    await work;
    await worker.delivery.serialized(() => Promise.resolve());
    platform.close();
  }
});

Deno.test('Commons explicit release revalidates retained bytes and Worker budgets before a new grant', async () => {
  const fixture = await commonsFixture();
  const job = await createSignedJob(fixture.signer, {
    destination: 'b.test',
    txnId: 'utf8-budget',
    body: JSON.stringify({
      origin: fixture.remote.name,
      origin_server_ts: COMMONS_NOW,
      pdus: [],
      edus: [{ edu_type: 'custom', content: { text: 'é'.repeat(4000) } }],
    }),
  });
  const digest = await signedJobDigest(job);
  const bodyBytes = new TextEncoder().encode(job.body).length;
  const config = configuration({
    ...testBindings(),
    SERVER: fixture.remote.name,
  });
  const { store, platform } = setup(config);
  const seen: string[] = [];
  let peer = 403;
  function transport(signed: typeof job) {
    seen.push(canonicalJson(signed));
    return Promise.resolve(
      new Response(peer === 200 ? '{"pdus":{}}' : 'no', { status: peer }),
    );
  }
  function restart(limits: Partial<Config['limits']>) {
    return new Delivery(
      new CommonsStore(platform.storage, {
        ...config,
        limits: { ...config.limits, ...limits },
      }),
      transport,
      () => COMMONS_NOW,
    );
  }
  function snapshot() {
    return {
      outgoing: store.run('SELECT * FROM outgoing'),
      heads: store.run('SELECT * FROM heads'),
      pieces: store.run('SELECT * FROM pieces ORDER BY owner,part'),
      meta: store.run('SELECT * FROM meta ORDER BY name'),
    };
  }
  const delivery = new Delivery(store, transport, () => COMMONS_NOW);
  try {
    store.tx(() =>
      store.publish({
        revision: 1,
        home: fixture.context.peers[0],
        peers: [],
        rooms: [],
        routes: [{ server: 'b.test', host: 'fed.b.test' }],
      })
    );
    await delivery.submit(job, digest);
    platform.fire();
    await delivery.wake();
    const refused = snapshot();
    const smaller = restart({ transaction: bodyBytes - 1 });
    await assertRejects(
      () => smaller.resume('b.test', job.txnId, digest, 1),
      CommonsError,
    );
    assertEquals(snapshot(), refused);
    assertEquals(platform.alarm(), null);
    const wrapper = restart({ response: config.limits.private });
    await assertRejects(
      () => wrapper.resume('b.test', job.txnId, digest, 1),
      CommonsError,
    );
    assertEquals(snapshot(), refused);
    assertEquals(platform.alarm(), null);
    // Pairing is unchanged even when a deployment's private envelope shrinks.
    const privateBudget = restart({ private: 1024, response: 1024 });
    await assertRejects(
      () => privateBudget.resume('b.test', job.txnId, digest, 1),
      CommonsError,
    );
    assertEquals(snapshot(), refused);

    const row = store.job('b.test', job.txnId)!;
    const tampered = { ...job, body: job.body.replace('é', 'e') };
    store.tx(() =>
      store.writePayload('out:' + row.seq, tampered, config.limits.private)
    );
    const damaged = snapshot();
    await assertRejects(
      () => delivery.resume('b.test', job.txnId, digest, 1),
      CommonsError,
    );
    assertEquals(snapshot(), damaged);
    // Independently exercise the final synchronous byte comparison.
    assertThrows(
      () => store.tx(() => store.resume(row, 1, job, COMMONS_NOW)),
      CommonsError,
    );
    assertEquals(snapshot(), damaged);
    store.tx(() =>
      store.writePayload('out:' + row.seq, job, config.limits.private)
    );
    assertEquals(snapshot(), refused);

    peer = 200;
    const exact = restart({ transaction: bodyBytes });
    await exact.resume('b.test', job.txnId, digest, 1);
    assertEquals(store.job('b.test', job.txnId)!.generation, 1);
    await exact.resume('b.test', job.txnId, digest, 1);
    platform.fire();
    await exact.wake();
    assertEquals(store.job('b.test', job.txnId)!.state, 'answered');
    assertEquals(seen, [canonicalJson(job), canonicalJson(job)]);
    store.tx(() => store.settle('b.test', job.txnId, digest));
    const settled = snapshot();
    // Read-only delayed tokens must work with no payload and smaller budgets.
    const delayed = restart({
      transaction: 1024,
      private: 1024,
      response: 1024,
    });
    await delayed.resume('b.test', job.txnId, digest, 1);
    assertEquals(snapshot(), settled);
    assertEquals(platform.alarm(), null);
  } finally {
    platform.close();
  }
});

Deno.test('Commons review: actual lease, wake and finish plans use indexed head access', async () => {
  const { store, platform } = setup();
  try {
    const { make } = await jobs();
    const one = await make('b.test', 'plan');
    store.tx(() => store.submit(one.job, one.digest, COMMONS_NOW));
    platform.queries.length = 0;
    const head = store.dueHeads(COMMONS_NOW)[0];
    const lease = store.tx(() => store.lease(head, COMMONS_NOW, 1000))!;
    store.tx(() =>
      store.finish(lease, { kind: 'pending', status: 503 }, COMMONS_NOW)
    );
    const queries = platform.queries.filter(({ query }) =>
      (query.startsWith('SELECT') || query.startsWith('UPDATE')) &&
      query.includes('heads')
    ).slice();
    const plans = queries.map(({ query, args }) => ({
      query,
      plan: store.run('EXPLAIN QUERY PLAN ' + query, ...args)
        .map((row) => String(row.detail)),
    }));
    const evidence = Deno.env.get('COMMONS_EVIDENCE');
    if (evidence) {
      await Deno.writeTextFile(
        evidence + '/query-plans.json',
        JSON.stringify(plans, null, 2),
      );
    }
    for (const { query, plan } of plans) {
      assert(
        !plan.some((line) => /\bSCAN (?:heads|h)\b|USE TEMP B-TREE/.test(line)),
        query + ': ' + plan.join('; '),
      );
      assert(
        plan.some((line) => /SEARCH (?:heads|h) USING/.test(line)),
        query + ': ' + plan.join('; '),
      );
    }
  } finally {
    platform.close();
  }
});

Deno.test('Commons review: an alarm leases six indexed heads and later pages drain around a held peer', async () => {
  const { store, platform } = setup();
  const { make, fixture } = await jobs();
  const held = deferred<Response>();
  const started = deferred<void>();
  let now = COMMONS_NOW;
  const seen: string[] = [];
  const delivery = new Delivery(store, function pageTransport(job) {
    seen.push(job.txnId);
    if (job.txnId === 'held') {
      started.resolve();
      return held.promise;
    }
    return Promise.resolve(Response.json({ pdus: {} }));
  }, () => now);
  let first: Promise<void> | undefined;
  try {
    const routes = Array.from({ length: 14 }, (_, index) => ({
      server: 'peer' + index + '.test',
      host: 'fed.peer' + index + '.test',
    }));
    store.tx(() =>
      store.publish({
        revision: 1,
        home: fixture.context.peers[0],
        peers: [],
        rooms: [],
        routes,
      })
    );
    for (const [index, route] of routes.entries()) {
      const one = await make(
        route.server,
        index === 0 ? 'held' : 'page-' + index,
      );
      await delivery.submit(one.job, one.digest);
    }
    let publicationReads = 0;
    const readPublication = store.publication.bind(store);
    store.publication = function countPublication() {
      publicationReads++;
      return readPublication();
    };
    platform.fire();
    first = delivery.wake();
    await started.promise;
    await delivery.serialized(() => Promise.resolve());
    assertEquals(seen.length, 6);
    assertEquals(publicationReads, 1);
    assert(
      platform.alarm() !== null,
      'unleased work and attempt leases remain covered',
    );
    now++;
    platform.fire();
    await delivery.wake();
    assertEquals(seen.length, 12);
    now++;
    platform.fire();
    await delivery.wake();
    assertEquals(seen.length, 14);
    assertEquals(new Set(seen).size, 14);
    assertEquals(store.job('peer13.test', 'page-13')!.state, 'answered');
    held.resolve(Response.json({ pdus: {} }));
    await first;
    assertEquals(store.heads(), []);
    assertEquals(platform.alarm(), null);
  } finally {
    held.resolve(Response.json({ pdus: {} }));
    await first?.catch(() => {});
    platform.close();
  }
});

Deno.test('Commons review: an infrastructure failure joins every started attempt before rejecting', async () => {
  const { store, platform } = setup();
  const { make, fixture } = await jobs();
  const held = deferred<Response>();
  const failed = deferred<void>();
  let settled = false;
  let rejected = false;
  let work: Promise<void> | undefined;
  try {
    store.tx(() =>
      store.publish({
        revision: 1,
        home: fixture.context.peers[0],
        peers: [],
        rooms: [],
        routes: ['b.test', 'c.test'].map((server) => ({
          server,
          host: 'fed.' + server,
        })),
      })
    );
    const delivery = new Delivery(
      store,
      (job) =>
        job.destination === 'c.test'
          ? held.promise
          : Promise.resolve(Response.json({ pdus: {} })),
      () => COMMONS_NOW,
    );
    const finish = store.finish.bind(store);
    store.finish = function failFirstFinish(attempt, outcome, now) {
      if (attempt.destination === 'b.test') {
        failed.resolve();
        throw new Error('injected local commit failure');
      }
      return finish(attempt, outcome, now);
    };
    for (const server of ['b.test', 'c.test']) {
      const one = await make(server, 'join');
      await delivery.submit(one.job, one.digest);
    }
    platform.fire();
    work = delivery.wake().then(() => {
      settled = true;
    }, () => {
      settled = true;
      rejected = true;
    });
    await failed.promise;
    await delivery.serialized(() => Promise.resolve());
    await Promise.resolve();
    assertEquals(
      settled,
      false,
      'must join held attempt after sibling infrastructure failure',
    );
    held.resolve(Response.json({ pdus: {} }));
    await work;
    assert(rejected);
    assertEquals(store.job('c.test', 'join')!.state, 'answered');
  } finally {
    held.resolve(Response.json({ pdus: {} }));
    await work;
    platform.close();
  }
});

Deno.test('Commons review: status stays readable after many large accepted identities', async () => {
  const env = {
    ...testBindings(),
    MAX_PRIVATE_BYTES: '16384',
    MAX_OBLIGATION_BYTES: '8192',
    MAX_RESPONSE_BYTES: '1024',
  };
  const platform = testStorage();
  try {
    const object = new CommonsObject({
      storage: platform.storage,
      blockConcurrencyWhile: (run) => run(),
    }, env);
    const { make } = await jobs();
    for (let index = 0; index < 12; index++) {
      const one = await make(
        'peer' + index + '.test',
        'large-' + index + '-'.repeat(2000),
      );
      await object.delivery.submit(one.job, one.digest);
    }
    const response = await object.fetch(
      new Request('https://commons.internal/', {
        method: 'POST',
        body: JSON.stringify({ generation: env.GENERATION }),
        headers: {
          'x-commons-generation': env.GENERATION,
          'x-commons-operation': 'status',
        },
      }),
    );
    assertEquals(response.status, 200);
    const bytes = await response.text();
    assert(
      new TextEncoder().encode(bytes).length <= Number(env.MAX_PRIVATE_BYTES),
    );
    const status = JSON.parse(bytes);
    assertEquals(status.activeHeads, 12);
    assertEquals(status.headsTruncated, true);
    assert(status.heads.length > 0 && status.heads.length < 12);
    assertEquals(status.heads[0].destination, 'peer0.test');
    assertEquals(
      status.heads.map((head: { destination: string }) => head.destination),
      Array.from(
        { length: status.heads.length },
        (_, index) => 'peer' + index + '.test',
      ),
    );
    assertEquals(status.budgets.private, 16384);
    assertEquals(status.publication, null);
    const selections = platform.queries.filter(({ query }) =>
      query.startsWith('SELECT h.seq,o.destination')
    ).slice(0, 1);
    const plans = selections.map(({ query, args }) => ({
      query,
      plan: object.store.run('EXPLAIN QUERY PLAN ' + query, ...args)
        .map((row) => String(row.detail)),
    }));
    assertEquals(plans.length, 1);
    assert(
      plans[0].plan.some((line) => /SEARCH h USING.*heads_sequence/.test(line)),
    );
    assert(!plans[0].plan.some((line) => /SCAN h|USE TEMP B-TREE/.test(line)));
    const evidence = Deno.env.get('COMMONS_EVIDENCE');
    if (evidence) {
      await Deno.writeTextFile(
        evidence + '/bounded-status-proof.json',
        JSON.stringify(
          {
            bytes: new TextEncoder().encode(bytes).length,
            privateBudget: Number(env.MAX_PRIVATE_BYTES),
            activeHeads: status.activeHeads,
            detailsReturned: status.heads.length,
            headsTruncated: status.headsTruncated,
            destinations: status.heads.map((head: { destination: string }) =>
              head.destination
            ),
            plans,
          },
          null,
          2,
        ),
      );
    }
  } finally {
    platform.close();
  }
});

Deno.test('Commons review: compact peer JSON that expands beyond response budget retries unchanged', async () => {
  const config = configuration({
    ...testBindings(),
    MAX_RESPONSE_BYTES: '1024',
  });
  const { store, platform } = setup(config);
  const { make, fixture } = await jobs();
  const one = await make('b.test', 'expanded');
  const raw = '{"pdus":{"$x":{"extra":[' + Array(70).fill('1e20').join(',') +
    ']}}}';
  assert(new TextEncoder().encode(raw).length < 1024);
  assert(
    new TextEncoder().encode(JSON.stringify(JSON.parse(raw))).length > 1024,
  );
  let now = COMMONS_NOW;
  let calls = 0;
  const seen: string[] = [];
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    async function expandingPeer(request) {
      seen.push(JSON.stringify({
        method: request.method,
        target: new URL(request.url).pathname,
        body: await request.text(),
        authorization: request.headers.get('authorization'),
      }));
      return ++calls === 1 ? new Response(raw) : Response.json({ pdus: {} });
    },
  );
  try {
    store.tx(() =>
      store.publish({
        revision: 1,
        home: fixture.context.peers[0],
        peers: [],
        rooms: [],
        routes: [{ server: 'b.test', host: 'fed.b.test' }],
      })
    );
    const delivery = new Delivery(
      store,
      (job, _host, signal) =>
        fetch(`http://127.0.0.1:${server.addr.port}${job.uri}`, {
          method: job.method,
          body: job.body,
          headers: { authorization: job.authorization },
          signal,
          redirect: 'manual',
        }),
      () => now,
    );
    await delivery.submit(one.job, one.digest);
    platform.fire();
    await delivery.wake();
    assertEquals(store.job('b.test', 'expanded')!.state, 'pending');
    now = store.job('b.test', 'expanded')!.due;
    platform.fire();
    await delivery.wake();
    assertEquals(store.job('b.test', 'expanded')!.state, 'answered');
    assertEquals(new Set(seen).size, 1);
  } finally {
    await server.shutdown();
    platform.close();
  }
});
