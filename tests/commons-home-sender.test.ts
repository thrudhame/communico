import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { openStore, type Store } from '#engine/store/index.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { historicalServerSchema } from '#tests/fixtures/server-schema-history.ts';
import {
  archivePublication,
  authorizeCommonsResume,
  bindHome,
  commonsHomeSender,
  type PrivateOperations,
} from '#engine/commons-home/mod.ts';
import { commonsDeliveryStatus } from '#engine/commons-home/status.ts';
import {
  classifyDeliveryRow,
  COMMONS_JOB_STATES,
  CommonsDeliveryDivergence,
  commonsJobAttempts,
  commonsJobResult,
  commonsState,
  completeBatch,
  deliveryRowKey,
  type DispatchEnvelope,
  enqueueEdu,
  freezeBatch,
  frozenBatch,
  positiveCommonsAttempt,
  protectedDeliveryRows,
  recordSuccess,
  retireCommonsRoom,
  retireUngrantableBatch,
  sameDeliveryRow,
  validateFrozenEnvelope,
} from '#engine/server/delivery.ts';
import {
  peerStatus,
  pruneDestination,
  recordDeliveryCapacity,
  recoverableCommonsBatch,
  retryDestination,
  startSender,
} from '#engine/federation/sender.ts';
import { setConfigForTests } from '#engine/config.ts';
import { testSigner } from '#tests/fixtures/signer.ts';
import { commonsFixture } from '#tests/fixtures/commons.ts';
import type { Signer } from '#engine/room/signer.ts';
import { encodeEnvelope, transactionPdu } from '#engine/federation-envelope.ts';
import { commonsOutboxCut, outboxDue } from '#engine/server/read.ts';
import { createSignedJob, signedJobDigest } from '#engine/commons/job.ts';
import { openRoom, roomSchema } from '#engine/room/index.ts';
import { genesis } from '#tests/fixtures/genesis.ts';
import { finishRoomRemoval } from '#engine/server/removal.ts';
import { Conn, type Database } from '#engine/store/db.ts';
import { addBlock, removeBlock } from '#engine/federation/peers.ts';
import { resumeCoordinates } from '#root/api/admin/federation.ts';
import { resumeArguments } from '#root/tools/federation-outbox.ts';
import { canonicalJson } from '#engine/canonical-json.ts';

/** Capture the final view inside each successful transaction, not an eventual
 * read which a following settlement could already have repaired. */
function committedCapacityHistory(db: Database) {
  const transaction = db.tx.bind(db);
  const history: { txnId: string; state: string; capacity: string | null }[] =
    [];
  db.tx = (run, options) => {
    let snapshot: typeof history = [];
    return transaction(async function observeCapacityCommit(tx) {
      const value = await run(tx);
      snapshot = (await tx.query(
        'SELECT j.txn_id,j.state,s.status FROM commons_jobs j LEFT JOIN commons_delivery_status s ON s.destination=j.destination',
      )).map((row) => ({
        txnId: String(row.txn_id),
        state: String(row.state),
        capacity: row.status === null ? null : String(row.status),
      }));
      return value;
    }, options).then((value) => {
      history.push(...snapshot);
      return value;
    });
  };
  return {
    history,
    restore() {
      db.tx = transaction;
    },
  };
}

const binding = {
  home: 'local.test',
  origin: 'https://private.example',
  generation: 'pair-1',
  certificate: 'a'.repeat(64),
};
const settings = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});
async function withStore(
  run: (store: Store, reopen: () => Promise<Store>) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  let store = await openStore(settings(dir), {
    schemas: { server: serverSchema, room: roomSchema },
  });
  try {
    setConfigForTests({ federation: { refusedmillihours: 1 } });
    await bindHome(await store.server(), binding, [
      'remote.test',
      'other.test',
    ]);
    await run(store, async function reopen() {
      await store.close();
      store = await openStore(settings(dir), {
        schemas: { server: serverSchema, room: roomSchema },
      });
      return store;
    });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
    setConfigForTests({});
  }
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 10_000;
  while (!await check()) {
    if (Date.now() > end) throw new Error('condition did not arrive');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
async function queue(
  store: Store,
  destination = 'remote.test',
  id = 'one',
  room = '!r:local.test',
  mixed = false,
  nonempty = false,
): Promise<DispatchEnvelope> {
  const db = await store.server();
  const row = {
    room,
    pos: 1,
    destination,
    event: '$' + id,
    seq: 1,
    attempts: 0,
    addedMs: 1,
  };
  await db.execute(
    "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,?,?,?,'pending',?)",
    [room, 1, destination, row.event, 1],
  );
  if (mixed) {
    await db.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!kept:local.test',2,?,'$kept','pending',1)",
      [destination],
    );
  }
  const cut = await commonsOutboxCut(
    db,
    destination,
    Date.now(),
    'expiry',
    Number.MAX_SAFE_INTEGER,
  );
  const rows = await outboxDue(db, destination, Date.now(), 50, 'feed', cut!);
  const fixture = nonempty ? await commonsFixture() : null;
  const body = JSON.stringify({
    origin: binding.home,
    origin_server_ts: 1,
    pdus: fixture
      ? rows.map((row) =>
        transactionPdu({
          ...fixture.pdu,
          room_id: row.room,
          event_id: row.event,
        })
      )
      : [],
    edus: [{ edu_type: 'm.test', content: {} }],
  });
  await db.tx((tx) => enqueueEdu(tx, id, destination, 'm.test', {}));
  assert(
    await freezeBatch(db, destination, {
      txnId: id,
      body,
      rows,
      sources: [id],
    }),
  );
  return { destination, txnId: id, body };
}
function edge() {
  const jobs = new Map<string, Record<string, unknown>>();
  const submissions: string[] = [];
  let state = 'pending';
  let failSubmit = false;
  let failAck = false;
  let wrong = false;
  const operations: PrivateOperations = (op, fields) => {
    if (op === 'submit') {
      const job = fields.job as { destination: string; txnId: string };
      submissions.push(JSON.stringify(fields));
      jobs.set(job.txnId, {
        destination: job.destination,
        txnId: job.txnId,
        digest: fields.digest,
      });
      if (failSubmit) {
        failSubmit = false;
        throw new Error('ambiguous private submit');
      }
      return Promise.resolve({
        ...jobs.get(job.txnId),
        kind: 'commons-handoff',
        version: 1,
      });
    }
    const identity = jobs.get(String(fields.txnId)) ?? fields;
    if (op === 'settle') {
      if (failAck) {
        failAck = false;
        throw new Error('lost ACK response');
      }
      return Promise.resolve({ ...identity, state: 'settled', result: null });
    }
    return Promise.resolve({
      ...identity,
      digest: wrong ? 'wrong' : identity.digest,
      state,
      result: state === 'answered'
        ? {
          status: 200,
          body: { pdus: { '$one': { error: 'refused event' } } },
        }
        : null,
    });
  };
  return {
    operations,
    submissions,
    jobs,
    answer() {
      state = 'answered';
    },
    refuse() {
      state = 'refused';
    },
    ambiguous() {
      failSubmit = true;
    },
    loseAck() {
      failAck = true;
    },
    wrongIdentity() {
      wrong = true;
    },
  };
}
async function coordinator(
  store: Store,
  remote: ReturnType<typeof edge>,
  signer?: Signer,
) {
  return commonsHomeSender({
    db: await store.server(),
    binding,
    signer: signer ?? await testSigner(binding.home),
    operations: remote.operations,
    transactionBytes: 1024 * 1024,
    privateBytes: 8 * 1024 * 1024,
    timeoutMs: 1000,
  });
}

/** Budget tests use the real Commons verdict owner, not a bare fake dispatch
 * which would bypass the required prepared-job/settlement evidence. */
async function settlingTransport(store: Store, sent: DispatchEnvelope[]) {
  const remote = edge();
  remote.answer();
  const home = await coordinator(store, remote);
  await home.ready;
  return {
    settlement: home.settlement,
    async dispatch(envelope: DispatchEnvelope, signal?: AbortSignal) {
      sent.push(envelope);
      return await home.dispatch(envelope, signal);
    },
    stop: home.stop,
  };
}

function refusalRemote() {
  const remote = edge();
  const original = remote.operations;
  let state = 'refused';
  let attempt: unknown = 4;
  let omit = false, lost = false;
  const grants: Record<string, unknown>[] = [];
  let acknowledgments = 0;
  remote.operations = async (op, fields, signal) => {
    if (op === 'submit') return await original(op, fields, signal);
    if (op === 'settle') {
      acknowledgments++;
      return await original(op, fields, signal);
    }
    if (op === 'resume') {
      grants.push(structuredClone(fields));
      state = 'pending';
      if (lost) {
        lost = false;
        throw new Error('lost release reply');
      }
    }
    return {
      ...fields,
      state,
      ...(state === 'refused' && !omit ? { attempt } : {}),
      result: state === 'answered' ? { status: 200, body: { pdus: {} } } : null,
    };
  };
  return {
    remote,
    grants,
    get acknowledgments() {
      return acknowledgments;
    },
    reply(next: string, token: unknown = attempt, missing = false) {
      state = next;
      attempt = token;
      omit = missing;
    },
    loseRelease() {
      lost = true;
    },
  };
}

async function parkRefusal(store: Store, remote: ReturnType<typeof edge>) {
  const envelope = await queue(store);
  const home = await coordinator(store, remote);
  const abort = new AbortController();
  const pending = home.dispatch(envelope, abort.signal).catch((e) => e);
  try {
    await until(async () =>
      (await (await store.server()).query('SELECT state FROM commons_jobs'))[0]
        ?.state === 'refused'
    );
  } finally {
    abort.abort();
    await pending;
    await home.stop();
  }
  return envelope;
}

async function refusalRow(db: Database) {
  return (await db.query(
    'SELECT state,refused_attempt,resume_attempt FROM commons_jobs WHERE destination=?',
    ['remote.test'],
  ))[0];
}

Deno.test('Commons refusal validators distinguish stored history, permission and exact CLI/admin input', () => {
  assert(positiveCommonsAttempt(1));
  for (
    const bad of [null, undefined, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]
  ) {
    assert(!positiveCommonsAttempt(bad));
    if (bad !== null) {
      assertThrows(() =>
        commonsJobAttempts('remote.test', 'refused', bad, null)
      );
    }
  }
  for (const state of COMMONS_JOB_STATES) {
    assertEquals(commonsJobAttempts('remote.test', state, null, null), {
      refusedAttempt: null,
      resumeAttempt: null,
    });
    if (state !== 'prepared') commonsJobAttempts('remote.test', state, 4, null);
    if (state !== 'refused') {
      assertThrows(() => commonsJobAttempts('remote.test', state, 4, 4));
    }
  }
  assertThrows(() => commonsJobAttempts('remote.test', 'prepared', 4, null));
  assertThrows(() => commonsJobAttempts('remote.test', 'refused', null, 4));
  assertThrows(() => commonsJobAttempts('remote.test', 'refused', 4, 3));
  const fields = {
    destination: 'remote.test',
    txnId: 'one',
    digest: 'a'.repeat(64),
    attempt: 4,
  };
  assertEquals(resumeCoordinates(fields), fields);
  assertEquals(
    resumeArguments([
      'resume',
      fields.destination,
      fields.txnId,
      fields.digest,
      '4',
    ]),
    fields,
  );
  for (const bad of ['0', '-1', '1.2', '4e0', '04', '9007199254740992']) {
    assertThrows(() =>
      resumeArguments([
        'resume',
        fields.destination,
        fields.txnId,
        fields.digest,
        bad,
      ])
    );
  }
  for (const bad of [null, '4', 0, 1.5]) {
    assertThrows(() => resumeCoordinates({ ...fields, attempt: bad }));
  }
});

Deno.test('Commons refusal history survives release, reopen, newer refusal, completion and ACK', async () => {
  await withStore(async (store, reopen) => {
    let db = await store.server();
    const edge = refusalRemote();
    const envelope = await parkRefusal(store, edge.remote);
    const [{ digest, job: bytes }] = await db.query(
      'SELECT digest,job FROM commons_jobs',
    );
    const approve = (attempt = 4) =>
      authorizeCommonsResume(
        db,
        binding.home,
        envelope.destination,
        envelope.txnId,
        String(digest),
        attempt,
      );
    await assertRejects(() =>
      authorizeCommonsResume(
        db,
        'foreign.test',
        envelope.destination,
        envelope.txnId,
        String(digest),
        4,
      )
    );
    await addBlock(db, 'remote.test', null);
    await assertRejects(() => approve());
    await removeBlock(db, 'remote.test');
    await Promise.all([approve(), approve()]);
    assertEquals(await refusalRow(db), {
      state: 'refused',
      refused_attempt: 4,
      resume_attempt: 4,
    });
    let home = await coordinator(store, edge.remote);
    await home.ready;
    assertEquals(await refusalRow(db), {
      state: 'handed-off',
      refused_attempt: 4,
      resume_attempt: null,
    });
    assertEquals(edge.grants.length, 1);
    await home.stop();
    store = await reopen();
    db = await store.server();
    home = await coordinator(store, edge.remote, {
      ...await testSigner(binding.home),
      keyId: 'ed25519:rotated',
      sign: () => {
        throw new Error('retained refusal must not be signed again');
      },
    });
    try {
      await home.ready;
      for (const token of [3, 4, null, '5', 1.5]) {
        edge.reply('refused', token);
        await home.reconcile();
        assertEquals(await refusalRow(db), {
          state: 'handed-off',
          refused_attempt: 4,
          resume_attempt: null,
        });
      }
      edge.reply('refused', undefined, true);
      await home.reconcile();
      assertEquals((await refusalRow(db)).state, 'handed-off');
      edge.reply('refused', 5);
      await home.reconcile();
      assertEquals(await refusalRow(db), {
        state: 'refused',
        refused_attempt: 5,
        resume_attempt: null,
      });
      await assertRejects(() => approve());
      await approve(5);
      await home.reconcile();
      edge.reply('answered');
      const pending = home.dispatch(envelope);
      await home.reconcile();
      const response = await pending;
      await db.tx(async (tx) => {
        await home.settlement(tx, envelope, response);
        await completeBatch(
          tx,
          envelope.destination,
          await validateFrozenEnvelope(tx, envelope),
        );
        await recordSuccess(tx, envelope.destination);
      });
      await home.reconcile();
      assertEquals(await refusalRow(db), {
        state: 'acknowledged',
        refused_attempt: 5,
        resume_attempt: null,
      });
      assertEquals(
        (await db.query('SELECT job FROM commons_jobs'))[0].job,
        bytes,
      );
      assertEquals(edge.remote.submissions.length, 1);
      assertEquals(edge.grants.map((grant) => grant.attempt), [4, 5]);
      assertEquals(edge.acknowledgments, 1);
      assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 1);
    } finally {
      await home.stop();
    }
  });
});

Deno.test('Commons approved refusal keeps intent under body/request capacity and blocks, bounded lookup confirms prior release', async () => {
  for (const limit of ['body', 'request', 'blocked']) {
    await withStore(async (store) => {
      const db = await store.server(), edge = refusalRemote();
      const envelope = await parkRefusal(store, edge.remote);
      const [{ digest, job }] = await db.query(
        'SELECT digest,job FROM commons_jobs',
      );
      await authorizeCommonsResume(
        db,
        binding.home,
        envelope.destination,
        envelope.txnId,
        String(digest),
        4,
      );
      const identity = {
        generation: binding.generation,
        destination: envelope.destination,
        txnId: envelope.txnId,
        digest,
      };
      if (limit === 'blocked') await addBlock(db, 'remote.test', null);
      const home = commonsHomeSender({
        db,
        binding,
        signer: await testSigner(binding.home),
        operations: edge.remote.operations,
        transactionBytes: limit === 'body' ? 1 : 1024 * 1024,
        privateBytes: limit === 'request'
          ? new TextEncoder().encode(JSON.stringify(identity)).length
          : 8 * 1024 * 1024,
      });
      try {
        await home.ready;
        assertEquals(edge.grants.length, 0);
        assertEquals(await refusalRow(db), {
          state: 'refused',
          refused_attempt: 4,
          resume_attempt: 4,
        });
        const status = (await commonsDeliveryStatus(db, 'remote.test'))![0];
        assertEquals(status.jobs[0].resume, 'queued');
        assertEquals(status.jobs[0].attempt, 4);
        if (limit !== 'blocked') {
          assertEquals(status.capacity, 'transaction-capacity-mismatch');
        }
        assertEquals(
          (await db.query('SELECT job FROM commons_jobs'))[0].job,
          job,
        );
      } finally {
        await home.stop();
        if (limit === 'blocked') await removeBlock(db, 'remote.test');
      }
      const restored = await coordinator(store, edge.remote);
      try {
        await restored.ready;
        assertEquals(edge.grants.length, 1);
        assertEquals(await refusalRow(db), {
          state: 'handed-off',
          refused_attempt: 4,
          resume_attempt: null,
        });
        assertEquals(
          (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
          null,
        );
      } finally {
        await restored.stop();
      }
    });
  }
});

Deno.test('Commons lost release across restart recovers below budget from pending or answered without another grant', async () => {
  for (const state of ['pending', 'answered', 'refused']) {
    await withStore(async (store, reopen) => {
      let db = await store.server();
      const edge = refusalRemote(),
        envelope = await parkRefusal(store, edge.remote);
      const [{ digest }] = await db.query('SELECT digest FROM commons_jobs');
      await authorizeCommonsResume(
        db,
        binding.home,
        envelope.destination,
        envelope.txnId,
        String(digest),
        4,
      );
      edge.loseRelease();
      let home = await coordinator(store, edge.remote);
      await home.ready;
      assertEquals(await refusalRow(db), {
        state: 'refused',
        refused_attempt: 4,
        resume_attempt: 4,
      });
      await home.stop();
      store = await reopen();
      db = await store.server();
      edge.reply(state, 5);
      const history = committedCapacityHistory(db);
      home = commonsHomeSender({
        db,
        binding,
        signer: await testSigner(binding.home),
        operations: edge.remote.operations,
        transactionBytes: 1,
        privateBytes: 8 * 1024 * 1024,
      });
      try {
        await home.ready;
        assertEquals(edge.grants.length, 1);
        assertEquals(await refusalRow(db), {
          state: state === 'pending' ? 'handed-off' : state,
          refused_attempt: state === 'refused' ? 5 : 4,
          resume_attempt: null,
        });
        if (state === 'refused') {
          await assertRejects(() =>
            authorizeCommonsResume(
              db,
              binding.home,
              envelope.destination,
              envelope.txnId,
              String(digest),
              4,
            )
          );
          return;
        }
        edge.reply('answered');
        await home.reconcile();
        const response = await home.dispatch(envelope);
        await db.tx(async (tx) => {
          await home.settlement(tx, envelope, response);
          await completeBatch(
            tx,
            envelope.destination,
            await validateFrozenEnvelope(tx, envelope),
          );
          await recordSuccess(tx, envelope.destination);
        });
        await home.reconcile();
        assertEquals(edge.acknowledgments, 1);
        assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 1);
        assert(
          history.history.filter((row) =>
            row.state === 'handed-off' || row.state === 'answered'
          ).every((row) => row.capacity === null),
        );
      } finally {
        history.restore();
        await home.stop();
      }
    });
  }
});

Deno.test('Commons legacy refusal learns only by read, concurrent operator approval survives in-flight result', async () => {
  await withStore(async (store) => {
    const db = await store.server(), edge = refusalRemote();
    edge.reply('refused', undefined, true);
    const envelope = await parkRefusal(store, edge.remote);
    assertEquals(
      (await commonsDeliveryStatus(db, 'remote.test'))![0].jobs[0].resume,
      'unavailable',
    );
    const [{ digest }] = await db.query('SELECT digest FROM commons_jobs');
    await assertRejects(() =>
      authorizeCommonsResume(
        db,
        binding.home,
        envelope.destination,
        envelope.txnId,
        String(digest),
        4,
      )
    );
    edge.reply('refused', 4);
    let home = await coordinator(store, edge.remote);
    await home.ready;
    await home.stop();
    assertEquals(await refusalRow(db), {
      state: 'refused',
      refused_attempt: 4,
      resume_attempt: null,
    });
    await authorizeCommonsResume(
      db,
      binding.home,
      envelope.destination,
      envelope.txnId,
      String(digest),
      4,
    );
    const entered = deferred(), release = deferred();
    const original = edge.remote.operations;
    edge.remote.operations = async (op, fields, signal) => {
      if (op === 'result') {
        entered.resolve();
        await release.promise;
      }
      return await original(op, fields, signal);
    };
    home = commonsHomeSender({
      db,
      binding,
      signer: await testSigner(binding.home),
      operations: edge.remote.operations,
      transactionBytes: 1,
      privateBytes: 8 * 1024 * 1024,
    });
    try {
      await entered.promise;
      // Idempotent approval can race the private read without being divergence.
      await authorizeCommonsResume(
        db,
        binding.home,
        envelope.destination,
        envelope.txnId,
        String(digest),
        4,
      );
      release.resolve();
      await home.ready;
      assertEquals(await refusalRow(db), {
        state: 'refused',
        refused_attempt: 4,
        resume_attempt: 4,
      });
      assertEquals(
        (await commonsDeliveryStatus(db, 'remote.test'))![0].divergence,
        null,
      );
    } finally {
      release.resolve();
      await home.stop();
    }
  });
});

Deno.test('Commons refusal digest cut treats racing approval as retry, and block before grant as read-only', async () => {
  for (const change of ['approval', 'block']) {
    await withStore(async (store) => {
      const db = await store.server(), edge = refusalRemote();
      const envelope = await parkRefusal(store, edge.remote);
      const [{ digest }] = await db.query('SELECT digest FROM commons_jobs');
      const approve = () =>
        authorizeCommonsResume(
          db,
          binding.home,
          envelope.destination,
          envelope.txnId,
          String(digest),
          4,
        );
      if (change === 'block') await approve();
      const original = crypto.subtle.digest,
        entered = deferred(),
        release = deferred();
      let first = true;
      Reflect.set(
        crypto.subtle,
        'digest',
        async function holdResumeDigest(
          ...args: Parameters<SubtleCrypto['digest']>
        ) {
          if (first) {
            first = false;
            entered.resolve();
            await release.promise;
          }
          return Reflect.apply(original, crypto.subtle, args);
        },
      );
      const home = await coordinator(store, edge.remote);
      try {
        await entered.promise;
        if (change === 'approval') await approve();
        else await addBlock(db, 'remote.test', null);
        release.resolve();
        await home.ready;
        assertEquals(edge.grants.length, 0);
        assertEquals(await refusalRow(db), {
          state: 'refused',
          refused_attempt: 4,
          resume_attempt: 4,
        });
        assertEquals(
          (await commonsDeliveryStatus(db, 'remote.test'))![0].divergence,
          null,
        );
        if (change === 'block') await removeBlock(db, 'remote.test');
        await home.reconcile();
        assertEquals(edge.grants.length, 1);
      } finally {
        release.resolve();
        Reflect.set(crypto.subtle, 'digest', original);
        await home.stop();
      }
    });
  }
});

Deno.test('Commons refusal schema upgrades a retained v92 parked job with unknown attempt', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(settings(dir), {
    schemas: { server: historicalServerSchema(92) },
  });
  try {
    let db = await store.server();
    await bindHome(db, binding, ['remote.test']);
    const envelope = await queue(store);
    const job = await createSignedJob(await testSigner(binding.home), envelope);
    const digest = await signedJobDigest(job);
    await db.execute('UPDATE commons_selections SET prepared_digest=?', [
      digest,
    ]);
    await db.execute(
      "INSERT INTO commons_jobs(destination,txn_id,generation,job,digest,state,result,diagnostic) VALUES(?,?,?,?,?,'refused',NULL,'remote-refused')",
      [
        envelope.destination,
        envelope.txnId,
        binding.generation,
        canonicalJson(job),
        digest,
      ],
    );
    await store.close();
    store = await openStore(settings(dir), {
      schemas: { server: serverSchema },
    });
    db = await store.server();
    assertEquals(await refusalRow(db), {
      state: 'refused',
      refused_attempt: null,
      resume_attempt: null,
    });
    assertEquals(
      (await commonsDeliveryStatus(db, 'remote.test'))![0].jobs[0].resume,
      'unavailable',
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('Commons Home schema: v91 migration equals fresh, binding and publication survive reopen', async () => {
  const dir = await Deno.makeTempDir();
  let old = await openStore(settings(dir + '/old'), {
    schemas: { server: historicalServerSchema(91) },
  });
  const fresh = await openStore(settings(dir + '/fresh'), {
    schemas: { server: serverSchema },
  });
  try {
    await old.server();
    await old.close();
    old = await openStore(settings(dir + '/old'), {
      schemas: { server: serverSchema },
    });
    const sql =
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '__turso%' ORDER BY type,name";
    assertEquals(
      await (await old.server()).query(sql),
      await (await fresh.server()).query(sql),
    );
    await bindHome(await old.server(), binding, ['remote.test']);
    const db = await old.server();
    await assertRejects(() =>
      bindHome(db, { ...binding, generation: 'foreign' }, [])
    );
    const fixture = await commonsFixture();
    const publication = {
      revision: 1,
      home: { ...fixture.context.peers[0], server: binding.home },
      peers: [],
      rooms: [],
      routes: [],
    };
    const digest = await archivePublication(
      await old.server(),
      binding,
      publication,
      {},
    );
    await old.close();
    old = await openStore(settings(dir + '/old'), {
      schemas: { server: serverSchema },
    });
    assertEquals(
      await (await old.server()).query(
        'SELECT digest,state FROM commons_publications',
      ),
      [{ digest, state: 'pending' }],
    );
    const reopened = await old.server();
    await assertRejects(() =>
      bindHome(reopened, { ...binding, generation: 'foreign' }, ['remote.test'])
    );
  } finally {
    await old.close();
    await fresh.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('Commons cut correction: publication bytes, revision, generations and binding are one caller snapshot', async () => {
  await withStore(async (store) => {
    const db = await store.server();
    const fixture = await commonsFixture();
    const publication = {
      revision: 1,
      home: { ...fixture.context.peers[0], server: binding.home },
      peers: [],
      routes: [],
      rooms: [...fixture.context.rooms],
    };
    const ownedBinding = { ...binding };
    const generations = { [publication.rooms[0].roomId]: 'first' };
    const expected = structuredClone(publication);
    const write = archivePublication(
      db,
      ownedBinding,
      publication,
      generations,
    );
    publication.revision = 2;
    publication.rooms.length = 0;
    generations[expected.rooms[0].roomId] = 'second';
    ownedBinding.generation = 'changed';
    await write;
    const [row] = await db.query('SELECT * FROM commons_publications');
    assertEquals(JSON.parse(String(row.publication)), expected);
    assertEquals(Number(row.revision), 1);
    assertEquals(JSON.parse(String(row.room_generations)), {
      [expected.rooms[0].roomId]: 'first',
    });
    assertEquals(
      Number(
        (await db.query('SELECT publication_head FROM commons_binding'))[0]
          .publication_head,
      ),
      1,
    );
  });
});

Deno.test('Commons cut correction: enrollment and coordinator own their binding and destination inputs', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(settings(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    const input = { ...binding };
    const destinations = ['remote.test'];
    const enrollment = bindHome(db, input, destinations);
    input.generation = 'changed';
    destinations.push('foreign.test');
    await enrollment;
    assertEquals(
      (await db.query('SELECT generation FROM commons_binding'))[0].generation,
      binding.generation,
    );
    assertEquals(
      await db.query('SELECT destination FROM commons_destinations'),
      [{ destination: 'remote.test' }],
    );
    const envelope = await queue(store);
    const remote = edge();
    remote.answer();
    const privateBinding = { ...binding };
    const home = commonsHomeSender({
      db,
      binding: privateBinding,
      signer: await testSigner(binding.home),
      operations: remote.operations,
      transactionBytes: 1024 * 1024,
      privateBytes: 8 * 1024 * 1024,
    });
    privateBinding.home = 'foreign.test';
    privateBinding.generation = 'changed';
    try {
      await home.ready;
      await home.dispatch(envelope);
      assertEquals(
        JSON.parse(remote.submissions[0]).generation,
        binding.generation,
      );
    } finally {
      await home.stop();
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('Commons cut correction: exact completion requires the atomic validated settlement transition', async () => {
  await withStore(async (store) => {
    const db = await store.server();
    const envelope = await queue(store);
    const batch = await db.tx((tx) => validateFrozenEnvelope(tx, envelope));
    await assertRejects(
      () => db.tx((tx) => completeBatch(tx, envelope.destination, batch)),
      CommonsDeliveryDivergence,
    );
    const remote = edge();
    remote.answer();
    const home = await coordinator(store, remote);
    try {
      const response = await home.dispatch(envelope);
      await assertRejects(
        () => db.tx((tx) => completeBatch(tx, envelope.destination, batch)),
        CommonsDeliveryDivergence,
      );
      assertEquals(
        (await db.query('SELECT state FROM outbox'))[0].state,
        'pending',
      );
      assertEquals(
        (await db.query('SELECT state FROM edu_outbox'))[0].state,
        'pending',
      );
      await db.tx(async (tx) => {
        await home.settlement(tx, envelope, response);
        await completeBatch(tx, envelope.destination, batch);
        await recordSuccess(tx, envelope.destination);
      });
      assertEquals(
        (await db.query('SELECT state FROM outbox'))[0].state,
        'sent',
      );
      assertEquals(
        (await db.query('SELECT attempts_total FROM peer_status'))[0]
          .attempts_total,
        1,
      );
      await home.reconcile();
      assertEquals(
        (await db.query('SELECT state FROM commons_jobs'))[0].state,
        'acknowledged',
      );
    } finally {
      await home.stop();
    }
  });
});

Deno.test('Commons cut correction: missing generation cannot retire unfrozen bound work', async () => {
  await withStore(async (store) => {
    const db = await store.server();
    const room = '!held:local.test';
    await db.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,1,'remote.test','$held','pending',1)",
      [room],
    );
    const cut = await commonsOutboxCut(db, 'remote.test', 10, 'expiry', 10);
    const [row] = await outboxDue(db, 'remote.test', 10, 50, 'feed', cut!);
    assertEquals(
      await db.tx((tx) => classifyDeliveryRow(tx, row, 1000, 500)),
      'held',
    );
    await assertRejects(() =>
      db.tx(async (tx) => {
        await retireCommonsRoom(tx, room, null);
        await tx.execute('DELETE FROM outbox WHERE room=?', [room]);
      }), CommonsDeliveryDivergence);
    assertEquals(
      (await db.query('SELECT capacity_bytes FROM outbox'))[0].capacity_bytes,
      1000,
    );
    await db.tx(async (tx) => {
      await retireCommonsRoom(tx, room, 'known');
      await tx.execute('DELETE FROM outbox WHERE room=?', [room]);
    });
    await db.tx((tx) => retireCommonsRoom(tx, room, null));
  });
});

Deno.test('Commons blocked restart correction: real sender settles exact custody without a grant or fresh selection', async () => {
  await withStore(async (store, reopen) => {
    const remote = edge();
    const calls: string[] = [];
    const operations = remote.operations;
    remote.operations = (op, fields, signal) => {
      calls.push(op);
      return operations(op, fields, signal);
    };
    await prepareAmbiguous(store, remote, 'restart-blocked');
    store = await reopen();
    const db = await store.server();
    await db.execute(
      "INSERT INTO federation_blocks(pattern,added_ms) VALUES('remote.test',1)",
    );
    await db.tx((tx) => enqueueEdu(tx, 'fresh', 'remote.test', 'm.test', {}));
    let signed = 0;
    const signer = await testSigner(binding.home);
    const home = await coordinator(store, remote, {
      ...signer,
      sign: () => {
        signed++;
        throw new Error('blocked signer');
      },
    });
    await home.ready;
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      dispatch: home.dispatch,
      settlement: home.settlement,
      publication: {
        order: 'restore',
        transactionId: () => {
          throw new Error('blocked fresh ID');
        },
        pdu: () => {
          throw new Error('blocked fresh lookup');
        },
      },
      drainEdus: () => {
        throw new Error('blocked extras');
      },
    });
    try {
      // Resume an unknown read through the real dispatch wait, then reconcile.
      await until(() => calls.filter((op) => op === 'result').length >= 2);
      remote.answer();
      await home.reconcile();
      await until(async () =>
        (await db.query('SELECT state FROM outbox'))[0].state === 'sent'
      );
      await home.reconcile();
      assertEquals(remote.submissions.length, 1);
      assertEquals(signed, 0);
      assertEquals(calls.filter((op) => op === 'settle').length, 1);
      assertEquals(
        (await db.query('SELECT state FROM commons_jobs'))[0].state,
        'acknowledged',
      );
      assertEquals(
        (await db.query("SELECT state FROM edu_outbox WHERE source='fresh'"))[0]
          .state,
        'pending',
      );
      assertEquals(
        (await db.query('SELECT attempts_total,failures FROM peer_status'))[0],
        { attempts_total: 1, failures: 0 },
      );
    } finally {
      await sender.stop();
      await home.stop();
    }
  });
});

Deno.test('Commons stored verdict correction: invalid result and residual completion cannot ACK or escape operator status', async () => {
  for (
    const damage of [
      'non200',
      'absent',
      'malformed',
      'incomplete',
      'diagnostic',
    ]
  ) {
    await withStore(async (store) => {
      const db = await store.server();
      const remote = edge();
      const envelope = await queue(store);
      remote.answer();
      let home = await coordinator(store, remote);
      await home.dispatch(envelope);
      await home.stop();
      if (damage === 'non200') {
        await db.execute(
          `UPDATE commons_jobs SET result='{"status":503,"body":{"pdus":{}}}'`,
        );
      }
      if (damage === 'absent') {
        await db.execute('UPDATE commons_jobs SET result=NULL');
      }
      if (damage === 'malformed') {
        await db.execute("UPDATE commons_jobs SET result='{'");
      }
      if (damage === 'incomplete') {
        await db.execute(
          "UPDATE commons_jobs SET state='settled-awaiting-ack'",
        );
      }
      if (damage === 'diagnostic') {
        await db.execute("UPDATE commons_jobs SET diagnostic='PRIVATE_MARKER'");
      }
      const calls: string[] = [];
      const operations = remote.operations;
      remote.operations = (op, fields, signal) => {
        const peer = op === 'submit'
          ? (fields.job as { destination: string }).destination
          : fields.destination;
        if (peer === 'remote.test') calls.push(op);
        return operations(op, fields, signal);
      };
      home = await coordinator(store, remote);
      let sender: ReturnType<typeof startSender> | undefined;
      try {
        await home.ready;
        if (damage !== 'diagnostic') {
          await db.tx((tx) =>
            enqueueEdu(tx, 'healthy', 'other.test', 'm.test', {})
          );
          sender = startSender({
            store,
            signer: { serverName: binding.home },
            dispatch: home.dispatch,
            settlement: home.settlement,
          });
          await until(async () =>
            (await db.query(
              "SELECT state FROM edu_outbox WHERE source='healthy'",
            ))[0].state === 'sent'
          );
        }
        assertEquals(calls, []);
        assertEquals(
          (await db.query('SELECT state FROM outbox'))[0].state,
          'pending',
        );
        const status = await commonsDeliveryStatus(db, null);
        assert(status!.some((row) => row.destination === 'other.test'));
        assert(!JSON.stringify(status).includes('PRIVATE_MARKER'));
        if (damage !== 'diagnostic') {
          assertEquals(
            status!.find((row) => row.destination === 'remote.test')!
              .divergence,
            'local-delivery-divergence',
          );
        }
        assertEquals(
          await db.query(
            "SELECT 1 FROM peer_status WHERE destination='remote.test'",
          ),
          [],
        );
      } finally {
        await sender?.stop();
        await home.stop();
      }
    });
  }
});

Deno.test('Commons blocked restart correction: ordinary unbound blocked expiry retains its existing owner path', async () => {
  await withStore(async (store) => {
    const db = await store.server();
    await db.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!direct',1,'direct.test','$old','pending',1)",
    );
    await db.execute(
      "INSERT INTO federation_blocks(pattern,added_ms) VALUES('direct.test',1)",
    );
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      dispatch: () => {
        throw new Error('blocked direct dispatch');
      },
    });
    try {
      await until(async () =>
        (await db.query(
          "SELECT state FROM outbox WHERE destination='direct.test'",
        ))[0].state === 'failed'
      );
      assertEquals(await db.query('SELECT 1 FROM commons_jobs'), []);
      assertEquals(await db.query('SELECT 1 FROM federation_batches'), []);
    } finally {
      await sender.stop();
    }
  });
});

Deno.test('Commons sender: ambiguous custody, rotated signer, restart and independent ACK with empty outbox', async () => {
  await withStore(async (store, reopen) => {
    const envelope = await queue(store);
    const remote = edge();
    remote.ambiguous();
    let home = await coordinator(store, remote);
    const abort = new AbortController();
    const pending = home.dispatch(envelope, abort.signal).catch((e) => e);
    await until(() => remote.submissions.length === 1);
    abort.abort(new DOMException('restart', 'AbortError'));
    await pending;
    await home.stop();
    store = await reopen();
    const restarted = await store.server();
    await retryDestination(restarted, 'remote.test');
    assertEquals(await pruneDestination(restarted, 'remote.test'), 0);
    assertEquals(
      Number(
        (await restarted.query('SELECT added_ms FROM outbox'))[0].added_ms,
      ),
      1,
    );
    const rotated = await testSigner(binding.home);
    let signed = 0;
    home = await coordinator(store, remote, {
      ...rotated,
      sign: () => {
        signed++;
        return Promise.reject(new Error('must not sign stored job'));
      },
    });
    remote.answer();
    const response = await home.dispatch(envelope);
    assertEquals(signed, 0);
    assertEquals(remote.submissions.length, 2);
    assertEquals(remote.submissions[0], remote.submissions[1]);
    const db = await store.server();
    await db.tx(async (tx) => {
      await home.settlement(tx, envelope, response);
      await completeBatch(
        tx,
        envelope.destination,
        await validateFrozenEnvelope(tx, envelope),
      );
      await recordSuccess(tx, envelope.destination);
    });
    assertEquals(await frozenBatch(db, envelope.destination), null);
    remote.loseAck();
    await home.reconcile();
    assertEquals(
      (await db.query('SELECT state FROM commons_jobs'))[0].state,
      'settled-awaiting-ack',
    );
    await home.stop();
    store = await reopen();
    home = await coordinator(store, remote);
    await home.reconcile();
    assertEquals(
      (await (await store.server()).query('SELECT state FROM commons_jobs'))[0]
        .state,
      'acknowledged',
    );
    const status = await commonsDeliveryStatus(await store.server(), null);
    assertEquals(status![1].jobs[0].eventErrors, 1);
    assert(!JSON.stringify(status).includes('authorization'));
    await home.stop();
  });
});

Deno.test('Commons sender: held result permits independent destination; stop cancels private call and wait without peer failure', async () => {
  await withStore(async (store) => {
    await queue(store);
    await queue(store, 'other.test', 'two', '!other:local.test');
    const remote = edge();
    const original = remote.operations;
    remote.operations = (op, fields, signal) => {
      if (op === 'result' && fields.destination === 'other.test') {
        return Promise.resolve({
          ...fields,
          state: 'answered',
          result: { status: 200, body: { pdus: {} } },
        });
      }
      return original(op, fields, signal);
    };
    const home = await coordinator(store, remote);
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      dispatch: home.dispatch,
      settlement: home.settlement,
    });
    try {
      await until(async () =>
        (await (await store.server()).query(
          "SELECT state FROM outbox WHERE destination='other.test'",
        ))[0].state === 'sent'
      );
      assertEquals(
        (await (await store.server()).query(
          "SELECT state FROM outbox WHERE destination='remote.test'",
        ))[0].state,
        'pending',
      );
      assertEquals(
        (await peerStatus(await store.server(), 'remote.test')).failures,
        0,
      );
    } finally {
      await sender.stop();
      await home.stop();
    }
    const reached = deferred();
    const hung = commonsHomeSender({
      db: await store.server(),
      binding,
      signer: await testSigner(binding.home),
      transactionBytes: 10000,
      privateBytes: 10000,
      operations: (_op, _fields, signal) => {
        reached.resolve();
        return new Promise((_r, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          })
        );
      },
    });
    const next = startSender({
      store,
      signer: { serverName: binding.home },
      dispatch: hung.dispatch,
      settlement: hung.settlement,
    });
    await reached.promise;
    await next.stop();
    await hung.stop();
  });
});

Deno.test('Commons ownership: retry, prune, expiry and reopen preserve exact frozen generations, rollback is atomic', async () => {
  await withStore(async (store, reopen) => {
    const envelope = await queue(store);
    const db = await store.server();
    await db.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!unrelated',2,'remote.test','$unrelated','pending',1)",
    );
    await retryDestination(db, 'remote.test');
    assertEquals(
      Number(
        (await db.query(
          "SELECT added_ms FROM outbox WHERE room='!r:local.test'",
        ))[0].added_ms,
      ),
      1,
    );
    assertEquals(await pruneDestination(db, 'remote.test'), 1);
    const remote = edge();
    remote.answer();
    const home = await coordinator(store, remote);
    let projected = 0;
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      dispatch: home.dispatch,
      settlement: async (tx, env, result) => {
        await home.settlement(tx, env, result);
        if (!projected++) throw new Error('rollback settlement');
      },
    });
    try {
      await until(() => projected > 0);
      assertEquals(
        (await db.query('SELECT state FROM outbox'))[0].state,
        'pending',
      );
      assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 0);
      sender.wake('remote.test');
      await until(async () =>
        (await db.query('SELECT state FROM outbox'))[0].state === 'sent'
      );
      assertEquals(remote.submissions.length, 1);
    } finally {
      await sender.stop();
      await home.stop();
    }
    store = await reopen();
    assertEquals(
      (await (await store.server()).query('SELECT txn_id FROM commons_jobs'))[0]
        .txn_id,
      envelope.txnId,
    );
  });
});

Deno.test('Commons refusal and invalid result identity never complete, resubmit or affect peer backoff', async () => {
  await withStore(async (store) => {
    const envelope = await queue(store);
    const remote = edge();
    remote.refuse();
    const home = await coordinator(store, remote);
    const abort = new AbortController();
    const pending = home.dispatch(envelope, abort.signal).catch((e) => e);
    await until(async () =>
      (await (await store.server()).query('SELECT state FROM commons_jobs'))[0]
        ?.state === 'refused'
    );
    await home.reconcile();
    await home.reconcile();
    assertEquals(remote.submissions.length, 1);
    assertEquals(
      (await peerStatus(await store.server(), 'remote.test')).failures,
      0,
    );
    abort.abort(new DOMException('stop', 'AbortError'));
    await pending;
    await home.stop();
    assertEquals(
      (await commonsDeliveryStatus(await store.server(), 'remote.test'))![0]
        .jobs[0].refusal,
      true,
    );
  });
  await withStore(async (store) => {
    const envelope = await queue(store);
    const remote = edge();
    remote.answer();
    remote.wrongIdentity();
    const home = await coordinator(store, remote);
    const abort = new AbortController();
    const pending = home.dispatch(envelope, abort.signal).catch((e) => e);
    await until(async () =>
      (await (await store.server()).query(
        'SELECT diagnostic FROM commons_jobs',
      ))[0]?.diagnostic === 'private-link-unavailable'
    );
    assertEquals(
      (await (await store.server()).query('SELECT state FROM outbox'))[0].state,
      'pending',
    );
    abort.abort();
    await pending;
    await home.stop();
  });
});

Deno.test('Commons room retirement: signing race retires ungranted selection; ambiguous job skips replacement room and completes EDU', async () => {
  await withStore(async (store) => {
    const envelope = await queue(store);
    const remote = edge();
    const signer = await testSigner(binding.home);
    const entered = deferred(), release = deferred();
    const home = await coordinator(store, remote, {
      ...signer,
      sign: async (bytes) => {
        entered.resolve();
        await release.promise;
        return signer.sign(bytes);
      },
    });
    const pending = home.dispatch(envelope).catch((e) => e);
    await entered.promise;
    const db = await store.server();
    await db.tx(async (tx) => {
      await retireCommonsRoom(tx, '!r:local.test', 'old-generation');
      await tx.execute("DELETE FROM outbox WHERE room='!r:local.test'");
    });
    release.resolve();
    assertEquals(
      ((await pending) as Error).constructor.name,
      'UnattemptedBatch',
    );
    assertEquals(remote.submissions.length, 0);
    await home.stop();
  });
  await withStore(async (store) => {
    const envelope = await queue(
      store,
      'remote.test',
      'one',
      '!r:local.test',
      true,
    );
    const remote = edge();
    remote.ambiguous();
    const db = await store.server();
    const home = await coordinator(store, remote);
    const abort = new AbortController();
    const first = home.dispatch(envelope, abort.signal).catch((e) => e);
    await until(() => remote.submissions.length === 1);
    await db.tx(async (tx) => {
      await retireCommonsRoom(tx, '!r:local.test', 'old-generation');
      await tx.execute("DELETE FROM outbox WHERE room='!r:local.test'");
      await tx.execute(
        "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!r:local.test',1,'remote.test','$one','pending',1)",
      );
    });
    abort.abort();
    await first;
    remote.answer();
    const response = await home.dispatch(envelope);
    await db.tx(async (tx) => {
      await home.settlement(tx, envelope, response);
      await completeBatch(
        tx,
        'remote.test',
        await validateFrozenEnvelope(tx, envelope),
      );
    });
    assertEquals(
      (await db.query("SELECT state FROM outbox WHERE room='!r:local.test'"))[0]
        .state,
      'pending',
    );
    assertEquals(
      (await db.query(
        "SELECT state FROM outbox WHERE room='!kept:local.test'",
      ))[0].state,
      'sent',
    );
    assertEquals(
      (await db.query('SELECT state FROM edu_outbox'))[0].state,
      'sent',
    );
    assertEquals(remote.submissions[0], remote.submissions[1]);
    await home.stop();
  });
});

Deno.test('Commons frozen association divergence fails before signing and settlement', async () => {
  await withStore(async (store) => {
    const envelope = await queue(store);
    const db = await store.server();
    await db.execute("UPDATE outbox SET event='$changed'");
    const home = await coordinator(store, edge());
    await assertRejects(
      () => home.dispatch(envelope),
      Error,
      'association diverged',
    );
    await home.stop();
  });
  await withStore(async (store) => {
    const envelope = await queue(store);
    const remote = edge();
    remote.answer();
    const home = await coordinator(store, remote);
    const response = await home.dispatch(envelope);
    const db = await store.server();
    await db.execute("UPDATE outbox SET event='$changed'");
    await assertRejects(
      () => db.tx((tx) => home.settlement(tx, envelope, response)),
      Error,
      'association diverged',
    );
    assertEquals(
      (await db.query('SELECT state FROM commons_jobs'))[0].state,
      'answered',
    );
    await home.stop();
  });
});

Deno.test('Commons sender budget: mixed PDU/reliable batch splits without truncation', async () => {
  await withStore(async (store) => {
    const fixture = await commonsFixture();
    const db = await store.server();
    const edu = { edu_type: 'm.test', content: { body: 'x'.repeat(500) } };
    const pdu = transactionPdu(fixture.pdu);
    const timestamp = Date.now();
    const capacity = Math.max(
      new TextEncoder().encode(
        encodeEnvelope(binding.home, timestamp, [pdu], []),
      ).length,
      new TextEncoder().encode(
        encodeEnvelope(binding.home, timestamp, [], [edu]),
      ).length,
    );
    await db.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,-1,'remote.test',?,'pending',?)",
      [fixture.pdu.room_id!, fixture.pdu.event_id!, timestamp],
    );
    await db.tx((tx) =>
      enqueueEdu(tx, 'mixed', 'remote.test', edu.edu_type, edu.content)
    );
    const sent: DispatchEnvelope[] = [];
    const transport = await settlingTransport(store, sent);
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: capacity,
      publication: {
        order: 'restore',
        transactionId: () => crypto.randomUUID(),
        pdu: () => Promise.resolve(fixture.pdu),
      },
      ...transport,
    });
    try {
      await until(async () =>
        (await db.query('SELECT state FROM outbox'))[0].state === 'sent' &&
        (await db.query('SELECT state FROM edu_outbox'))[0].state === 'sent'
      );
      assertEquals(sent.length, 2);
      assert(sent[0].txnId !== sent[1].txnId);
      const bodies = sent.map((envelope) => JSON.parse(envelope.body));
      assertEquals(bodies.flatMap((body) => body.pdus), [pdu]);
      assertEquals(bodies.flatMap((body) => body.edus), [edu]);
      assert(
        sent.every((envelope) =>
          new TextEncoder().encode(envelope.body).length <= capacity
        ),
      );
    } finally {
      await sender.stop();
      await transport.stop();
    }
  });
});

Deno.test('Commons late private response cannot replace a completed restart result', async () => {
  await withStore(async (store) => {
    const envelope = await queue(store);
    const remote = edge();
    const entered = deferred(), release = deferred<unknown>();
    const original = remote.operations;
    remote.operations = (op, fields, signal) => {
      if (op === 'result') {
        entered.resolve();
        return release.promise;
      }
      return original(op, fields, signal);
    };
    const home = await coordinator(store, remote);
    const pending = home.dispatch(envelope).catch((e) => e);
    await entered.promise;
    await home.stop();
    await pending;
    remote.operations = original;
    remote.answer();
    const next = await coordinator(store, remote);
    const response = await next.dispatch(envelope);
    const db = await store.server();
    await db.tx(async (tx) => {
      await next.settlement(tx, envelope, response);
      await completeBatch(
        tx,
        envelope.destination,
        await validateFrozenEnvelope(tx, envelope),
      );
    });
    await next.reconcile();
    release.resolve({
      ...remote.jobs.get(envelope.txnId),
      state: 'refused',
      result: null,
    });
    await Promise.resolve();
    assertEquals(
      (await db.query('SELECT state FROM commons_jobs'))[0].state,
      'acknowledged',
    );
    await next.stop();
  });
});

Deno.test('Commons sender budget: over-budget head parks, frozen bytes survive restart and repair', async () => {
  await withStore(async (store) => {
    const db = await store.server();
    await db.tx(async (tx) => {
      await enqueueEdu(tx, 'large', 'remote.test', 'm.test', {
        body: 'x'.repeat(1000),
      });
      await enqueueEdu(tx, 'small', 'other.test', 'm.test', {});
    });
    const sent: DispatchEnvelope[] = [];
    const transport = await settlingTransport(store, sent);
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 200,
      ...transport,
    });
    await until(async () =>
      (await db.query(
        "SELECT state FROM edu_outbox WHERE destination='other.test'",
      ))[0].state === 'sent'
    );
    await sender.stop();
    assertEquals(sent.length, 1);
    assertEquals(
      (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
      'transaction-capacity-mismatch',
    );
    const repaired = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 2000,
      ...transport,
    });
    await until(async () =>
      (await db.query(
        "SELECT state FROM edu_outbox WHERE destination='remote.test'",
      ))[0].state === 'sent'
    );
    await repaired.stop();
    assertEquals(sent.length, 2);
    await transport.stop();
  });
  await withStore(async (store, reopen) => {
    const envelope = await queue(store);
    store = await reopen();
    let calls = 0;
    const parked = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 1,
      dispatch: () => {
        calls++;
        return Promise.resolve({ pdus: {} });
      },
    });
    const db = await store.server();
    await until(async () =>
      (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity !== null
    );
    await parked.stop();
    assertEquals(calls, 0);
    assertEquals(
      (await frozenBatch(db, envelope.destination, true))!.body,
      envelope.body,
    );
    const sent: DispatchEnvelope[] = [];
    const transport = await settlingTransport(store, sent);
    const repaired = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 10000,
      ...transport,
    });
    await until(async () =>
      (await db.query('SELECT state FROM outbox'))[0].state === 'sent'
    );
    await repaired.stop();
    await transport.stop();
    assertEquals(sent, [envelope]);
  });
});

Deno.test('Commons capacity correction: old oversized PDU survives expiry, retry, prune and reopen until exact repair', async () => {
  await withStore(async (store, reopen) => {
    const fixture = await commonsFixture();
    const large = {
      ...fixture.pdu,
      content: { body: 'large\\é'.repeat(2000) },
    };
    let db = await store.server();
    await db.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,-1,'remote.test',?,'pending',1)",
      [large.room_id!, large.event_id!],
    );
    await db.tx((tx) => enqueueEdu(tx, 'barrier', 'other.test', 'm.test', {}));
    const sent: DispatchEnvelope[] = [];
    const transport = await settlingTransport(store, sent);
    let reads = 0;
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 2000,
      publication: {
        order: 'restore',
        transactionId: () => crypto.randomUUID(),
        pdu: () => {
          reads++;
          return Promise.resolve(large);
        },
      },
      ...transport,
    });
    try {
      await until(async () =>
        (await db.query("SELECT state FROM edu_outbox WHERE source='barrier'"))[
          0
        ]
          .state === 'sent'
      );
    } finally {
      await sender.stop();
      await transport.stop();
    }
    assertEquals((await db.query('SELECT state,added_ms FROM outbox'))[0], {
      state: 'pending',
      added_ms: 1,
    });
    assertEquals(sent.length, 1);
    assert(reads > 0);
    assertEquals((await peerStatus(db, 'remote.test')).failures, 0);
    assertEquals(
      (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
      'transaction-capacity-mismatch',
    );
    await retryDestination(db, 'remote.test');
    assertEquals(await pruneDestination(db, 'remote.test'), 0);
    assertEquals(
      (await db.query('SELECT added_ms FROM outbox'))[0].added_ms,
      1,
    );
    store = await reopen();
    db = await store.server();
    assertEquals(
      (await commonsDeliveryStatus(db, 'remote.test'))![0].retainedPdus,
      1,
    );
    const repairedTransport = await settlingTransport(store, sent);
    const repaired = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 100000,
      publication: {
        order: 'restore',
        transactionId: () => crypto.randomUUID(),
        pdu: () => Promise.resolve(large),
      },
      ...repairedTransport,
    });
    try {
      await until(async () =>
        (await db.query('SELECT state FROM outbox'))[0].state === 'sent'
      );
    } finally {
      await repaired.stop();
      await repairedTransport.stop();
    }
    assertEquals(sent.length, 2);
    assertEquals(JSON.parse(sent[1].body).pdus, [transactionPdu(large)]);
    assertEquals(
      (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
      null,
    );
  });
});

Deno.test('Commons capacity correction: scan past fifty oversized or missing PDUs without empty associations', async () => {
  for (const missing of [false, true]) {
    await withStore(async (store) => {
      const fixture = await commonsFixture();
      const db = await store.server();
      const now = Date.now();
      await db.tx(async (tx) => {
        for (let index = 1; index <= 51; index++) {
          await tx.execute(
            "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(? ,?,'remote.test',?,'pending',?)",
            ['!scan', -index, '$scan' + index, now],
          );
        }
      });
      const sent: DispatchEnvelope[] = [];
      const transport = await settlingTransport(store, sent);
      const reads: string[] = [];
      const sender = startSender({
        store,
        signer: { serverName: binding.home },
        transactionBytes: 2000,
        publication: {
          order: 'restore',
          transactionId: () => crypto.randomUUID(),
          pdu: (_room, event) => {
            reads.push(event);
            if (event !== '$scan51' && missing) {
              return Promise.reject(new Deno.errors.NotFound());
            }
            return Promise.resolve({
              ...fixture.pdu,
              event_id: event,
              content: {
                body: event === '$scan51' ? 'fits' : 'x'.repeat(10000),
              },
            });
          },
        },
        ...transport,
      });
      try {
        await until(async () =>
          (await db.query("SELECT state FROM outbox WHERE event='$scan51'"))[0]
            .state === 'sent'
        );
      } finally {
        await sender.stop();
        await transport.stop();
      }
      assertEquals(sent.length, 1);
      assertEquals(JSON.parse(sent[0].body).pdus.length, 1);
      assertEquals(JSON.parse(sent[0].body).pdus[0].content.body, 'fits');
      assertEquals(
        (await db.query(
          "SELECT COUNT(*) AS n FROM outbox WHERE state='pending'",
        ))[0]
          .n,
        50,
      );
      // One bounded initial cut, then the remaining held cut after completion.
      assert(reads.length <= 101);
      assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 1);
      assertEquals(
        (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
        missing ? null : 'transaction-capacity-mismatch',
      );
    });
  }
});

Deno.test('Commons final coverage: feed and restore scan past fifty, expose missing data and repair in original order', async () => {
  for (const order of ['feed', 'restore'] as const) {
    for (const missing of [false, true]) {
      await withStore(async (store, reopen) => {
        const fixture = await commonsFixture();
        let db = await store.server();
        const roomId = '!scan:local.test';
        await store.room(roomId, { create: true });
        const room = await openRoom(store, roomId);
        const pdus = Array.from({ length: 51 }, (_, index) => ({
          ...fixture.pdu,
          room_id: roomId,
          event_id: '$ordered' + index,
          content: { index, body: index === 50 ? 'fits' : 'x'.repeat(10000) },
        }));
        await room.tx(async (tx) => {
          for (const pdu of missing ? pdus.slice(50) : pdus) {
            await tx.events.insert(pdu.event_id, pdu);
          }
        });
        await db.tx(async (tx) => {
          for (const [index, pdu] of pdus.entries()) {
            const pos = order === 'feed' ? 100 - index : -index - 1;
            if (order === 'feed') {
              await tx.execute(
                'INSERT INTO feed(seq,room,pos,event,stay) VALUES(?,?,?,?,1)',
                [index + 1, roomId, pos, pdu.event_id],
              );
            }
            await tx.execute(
              "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,?,'remote.test',?,'pending',?)",
              [roomId, pos, pdu.event_id, Date.now()],
            );
          }
          await enqueueEdu(tx, 'independent', 'other.test', 'm.test', {});
        });
        const sent: DispatchEnvelope[] = [];
        let transport = await settlingTransport(store, sent);
        let sender = startSender({
          store,
          signer: { serverName: binding.home },
          transactionBytes: 2000,
          ...(order === 'restore'
            ? {
              publication: {
                order,
                transactionId: () => crypto.randomUUID(),
                pdu: async (_room: string, event: string) => {
                  const row = await room.tx((tx) => tx.events.get(event));
                  if (!row) throw new Deno.errors.NotFound();
                  return JSON.parse(row.pdu);
                },
              },
            }
            : {}),
          ...transport,
        });
        try {
          await until(async () =>
            (await db.query(
                "SELECT state FROM outbox WHERE event='$ordered50'",
              ))[0].state === 'sent' &&
            (await db.query(
                "SELECT state FROM edu_outbox WHERE source='independent'",
              ))[0].state === 'sent'
          );
        } finally {
          await sender.stop();
          await transport.stop();
        }
        assertEquals(
          sent.filter((e) => e.destination === 'remote.test').length,
          1,
        );
        assertEquals(
          JSON.parse(sent.find((e) => e.destination === 'remote.test')!.body)
            .pdus.map((p: { content: { index: number } }) => p.content.index),
          [50],
        );
        const status = (await commonsDeliveryStatus(db, 'remote.test'))![0];
        assertEquals(status.pendingPdus, 50);
        assertEquals(
          status.capacity,
          missing ? null : 'transaction-capacity-mismatch',
        );
        assertEquals(
          Reflect.get(status, 'missingData'),
          missing ? 'pdu-data-unavailable' : null,
        );
        assertEquals((await peerStatus(db, 'remote.test')).failures, 0);
        store = await reopen();
        db = await store.server();
        assertEquals(
          Reflect.get(
            (await commonsDeliveryStatus(db, 'remote.test'))![0],
            'missingData',
          ),
          missing ? 'pdu-data-unavailable' : null,
        );
        if (missing) {
          await (await openRoom(store, roomId)).tx(async (tx) => {
            for (const pdu of pdus.slice(0, 50)) {
              await tx.events.insert(pdu.event_id, pdu);
            }
          });
        }
        transport = await settlingTransport(store, sent);
        sender = startSender({
          store,
          signer: { serverName: binding.home },
          transactionBytes: 1024 * 1024,
          ...(order === 'restore'
            ? {
              publication: {
                order,
                transactionId: () => crypto.randomUUID(),
                pdu: async (_room: string, event: string) => {
                  const row = await (await openRoom(store, roomId)).tx((tx) =>
                    tx.events.get(event)
                  );
                  assert(row);
                  return JSON.parse(row.pdu);
                },
              },
            }
            : {}),
          ...transport,
        });
        try {
          await until(async () =>
            (await db.query(
              "SELECT COUNT(*) AS n FROM outbox WHERE state='pending'",
            ))[0].n === 0
          );
        } finally {
          await sender.stop();
          await transport.stop();
        }
        const remote = sent.filter((e) => e.destination === 'remote.test');
        assertEquals(remote.length, 2);
        assertEquals(
          JSON.parse(remote[1].body).pdus.map((
            p: { content: { index: number } },
          ) => p.content.index),
          Array.from({ length: 50 }, (_, i) => i),
        );
        assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 2);
        assertEquals(
          Reflect.get(
            (await commonsDeliveryStatus(db, 'remote.test'))![0],
            'missingData',
          ),
          null,
        );
        assertEquals(
          (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
          null,
        );
      });
    }
  }
});

Deno.test('Commons final coverage: expiry scans backoff pages and counts only proven fitting siblings', async () => {
  await withStore(async (store) => {
    const db = await store.server();
    const fixture = await commonsFixture();
    await db.tx(async (tx) => {
      for (let i = 1; i <= 53; i++) {
        await tx.execute(
          "INSERT INTO outbox(room,pos,destination,event,state,next_attempt_ms,added_ms) VALUES('!expiry',?,'remote.test',?,'pending',?,1)",
          [-i, '$expiry' + i, Date.now() + 3600000],
        );
      }
      await tx.execute(
        "INSERT INTO peer_status(destination,next_attempt_ms) VALUES('remote.test',?)",
        [Date.now() + 3600000],
      );
    });
    const reads: string[] = [];
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 2000,
      publication: {
        order: 'restore',
        transactionId: () => crypto.randomUUID(),
        pdu: (_room, event) => {
          reads.push(event);
          if (event === '$expiry53') throw new Deno.errors.NotFound();
          return Promise.resolve({
            ...fixture.pdu,
            content: {
              body: Number(event.slice(7)) <= 50 ? 'x'.repeat(10000) : 'fits',
            },
          });
        },
      },
      dispatch: () => Promise.reject(new Error('backoff cannot submit')),
    });
    try {
      await until(async () =>
        (await db.query(
          'SELECT COUNT(*) AS n FROM outbox WHERE capacity_bytes IS NOT NULL',
        ))[0].n === 50
      );
    } finally {
      await sender.stop();
    }
    assertEquals(reads.length, 53);
    assertEquals(
      (await db.query("SELECT COUNT(*) AS n FROM outbox WHERE state='failed'"))[
        0
      ].n,
      2,
    );
    assertEquals(
      (await db.query(
        "SELECT COUNT(*) AS n FROM outbox WHERE state='pending' AND capacity_bytes IS NOT NULL",
      ))[0].n,
      50,
    );
    assertEquals(
      (await db.query("SELECT state FROM outbox WHERE event='$expiry53'"))[0]
        .state,
      'pending',
    );
    const [refusal] = await db.query(
      "SELECT detail FROM federation_pending WHERE name='remote.test' AND kind='refused'",
    );
    assertEquals(JSON.parse(String(refusal.detail)).expired_rows, 2);
    assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 0);
  });
});

Deno.test('Commons final coverage: identical replacements cannot inherit stale oversized, expiry or freeze reads and fresh reads send', async () => {
  for (const phase of ['oversized', 'expiry', 'freeze']) {
    await withStore(async (store) => {
      const db = await store.server();
      const fixture = await commonsFixture();
      const room = '!replacement:local.test', event = '$replacement';
      const added = phase === 'freeze' ? Date.now() : 1;
      await db.execute(
        "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,-1,'remote.test',?,'pending',?)",
        [room, event, added],
      );
      const entered = deferred(), release = deferred(), classified = deferred();
      const sent: DispatchEnvelope[] = [];
      let transport = await settlingTransport(store, sent);
      let sender = startSender({
        store,
        signer: { serverName: binding.home },
        transactionBytes: 2000,
        publication: {
          order: 'restore',
          transactionId: () => crypto.randomUUID(),
          pdu: async () => {
            await db.tx(async (tx) => {
              await retireCommonsRoom(tx, room, 'old');
              await tx.execute('DELETE FROM outbox WHERE room=?', [room]);
              await tx.execute(
                "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,-1,'remote.test',?,'pending',?)",
                [room, event, added],
              );
            });
            entered.resolve();
            await release.promise;
            return {
              ...fixture.pdu,
              content: {
                body: phase === 'oversized' ? 'x'.repeat(10000) : 'fits',
              },
            };
          },
        },
        drainEdus: () => {
          classified.resolve();
          return [];
        },
        ...transport,
      });
      await entered.promise;
      if (phase === 'freeze') {
        // Let the real sender finish classification and reach packing while
        // live: cancellation must not be the reason the stale read cannot freeze.
        release.resolve();
        await classified.promise;
        await sender.stop();
      } else {
        const stopping = sender.stop();
        release.resolve();
        await stopping;
      }
      await transport.stop();
      assertEquals(sent, []);
      assertEquals(await db.query('SELECT 1 FROM federation_batches'), []);
      assertEquals(await db.query('SELECT 1 FROM commons_selections'), []);
      assertEquals(
        (await db.query(
          'SELECT state,capacity_bytes,commons_incarnation,commons_missing_data FROM outbox',
        ))[0],
        {
          state: 'pending',
          capacity_bytes: null,
          commons_incarnation: null,
          commons_missing_data: null,
        },
      );
      // Reconsider the replacement under a fresh cut, not the earlier expiry.
      setConfigForTests({ federation: { refusedmillihours: 1000000000 } });
      transport = await settlingTransport(store, sent);
      sender = startSender({
        store,
        signer: { serverName: binding.home },
        transactionBytes: 2000,
        publication: {
          order: 'restore',
          transactionId: () => crypto.randomUUID(),
          pdu: () =>
            Promise.resolve({
              ...fixture.pdu,
              content: { body: 'fresh replacement' },
            }),
        },
        ...transport,
      });
      try {
        await until(async () =>
          (await db.query('SELECT state FROM outbox'))[0].state === 'sent'
        );
      } finally {
        await sender.stop();
        await transport.stop();
      }
      assertEquals(sent.length, 1);
      assertEquals(
        JSON.parse(sent[0].body).pdus[0].content.body,
        'fresh replacement',
      );
      assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 1);
    });
  }
});

Deno.test('Commons capacity correction: identical replacement during byte lookup cannot inherit hold or expiry', async () => {
  for (const oversized of [false, true]) {
    await withStore(async (store) => {
      const fixture = await commonsFixture();
      const db = await store.server();
      const room = fixture.pdu.room_id!, event = fixture.pdu.event_id!;
      await db.execute(
        "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,-1,'remote.test',?,'pending',1)",
        [room, event],
      );
      let interposed = false;
      const sender = startSender({
        store,
        signer: { serverName: binding.home },
        transactionBytes: 2000,
        publication: {
          order: 'restore',
          transactionId: () => crypto.randomUUID(),
          pdu: async () => {
            if (!interposed) {
              interposed = true;
              await db.tx(async (tx) => {
                await retireCommonsRoom(tx, room, 'old');
                await tx.execute('DELETE FROM outbox WHERE room=?', [room]);
                await tx.execute(
                  "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,-1,'remote.test',?,'pending',1)",
                  [room, event],
                );
              });
            }
            return {
              ...fixture.pdu,
              content: { body: oversized ? 'x'.repeat(10000) : 'fits' },
            };
          },
        },
        dispatch: () => Promise.reject(new Error('stale read dispatched')),
      });
      try {
        await until(() => interposed);
      } finally {
        await sender.stop();
      }
      assertEquals(
        (await db.query('SELECT state,added_ms FROM outbox'))[0],
        { state: 'pending', added_ms: 1 },
      );
      assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 0);
    });
  }
});

Deno.test('Commons queue cuts: tagged pages have stable order and high water, mutation invalidates only the captured incarnation', async () => {
  await withStore(async (store) => {
    const db = await store.server();
    const now = Date.now();
    await db.tx(async (tx) => {
      for (
        const [room, pos, event, seq] of [
          ['!b', 1, '$b', 2],
          ['!a', 2, '$a', 1],
        ] as const
      ) {
        await tx.execute(
          'INSERT INTO feed(seq,room,pos,event,stay) VALUES(?,?,?,?,1)',
          [seq, room, pos, event],
        );
        await tx.execute(
          "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,?,'remote.test',?,'pending',1)",
          [room, pos, event],
        );
      }
    });
    const cut = await commonsOutboxCut(db, 'remote.test', now, 'feed');
    assert(cut);
    const first = await outboxDue(db, 'remote.test', now, 1, 'feed', cut);
    assertEquals(first[0].event, '$a');
    assert(first[0].incarnation);
    await db.execute(
      "INSERT INTO feed(seq,room,pos,event,stay) VALUES(3,'!c',3,'$c',1)",
    );
    await db.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!c',3,'remote.test','$c','pending',1)",
    );
    cut.after = [first[0].seq, first[0].room, first[0].pos];
    const second = await outboxDue(db, 'remote.test', now, 50, 'feed', cut);
    assertEquals(second.map((row) => row.event), ['$b']);
    // A retry preserves the incarnation, but added_ms changes the read cut.
    await retryDestination(db, 'remote.test');
    assertEquals(
      await db.tx((tx) => classifyDeliveryRow(tx, first[0], 10000, 2000)),
      'stale',
    );
    assertEquals(
      (await db.query(
        "SELECT commons_incarnation FROM outbox WHERE event='$a'",
      ))[0]
        .commons_incarnation,
      first[0].incarnation,
    );
    const currentCut = await commonsOutboxCut(
      db,
      'remote.test',
      Date.now(),
      'feed',
    );
    assert(currentCut);
    const [original] = await outboxDue(
      db,
      'remote.test',
      Date.now(),
      1,
      'feed',
      currentCut,
    );
    await db.tx(async (tx) => {
      await tx.execute("DELETE FROM outbox WHERE event='$a'");
      await tx.execute(
        "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!a',2,'remote.test','$a','pending',?)",
        [original.addedMs],
      );
    });
    assertEquals(
      await db.tx((tx) =>
        classifyDeliveryRow(tx, original, 100, 2000, Date.now())
      ),
      'stale',
    );
    assertEquals(
      await db.tx((tx) => classifyDeliveryRow(tx, original, null, 2000)),
      'stale',
    );
    assertEquals(
      (await db.query(
        "SELECT commons_missing_data FROM outbox WHERE event='$a'",
      ))[0].commons_missing_data,
      null,
    );
    assertEquals(
      await freezeBatch(db, 'remote.test', {
        txnId: 'stale',
        body: encodeEnvelope(binding.home, now, [], []),
        rows: [original],
        sources: [],
      }),
      false,
    );
    const [replacement] = await outboxDue(
      db,
      'remote.test',
      Date.now(),
      1,
      'feed',
      currentCut,
    );
    assert(replacement.incarnation !== original.incarnation);
    assertEquals(
      await db.tx((tx) => classifyDeliveryRow(tx, replacement, 10000, 2000)),
      'held',
    );
    assertEquals(await pruneDestination(db, 'remote.test'), 2);
    assertEquals(
      (await db.query('SELECT event,state FROM outbox'))[0],
      { event: '$a', state: 'pending' },
    );
  });
});

Deno.test('Commons receipt correction: projection lists cannot redefine selection, mutation or retirement ownership', async () => {
  for (const field of ['pdu_rows', 'edu_sources']) {
    await withStore(async (store) => {
      const envelope = await queue(
        store,
        'remote.test',
        'receipt',
        '!r:local.test',
        true,
        true,
      );
      const db = await store.server();
      const original = await frozenBatch(db, 'remote.test', true);
      assert(original);
      await db.execute(
        `UPDATE federation_batches SET ${field}=? WHERE destination='remote.test'`,
        [
          field === 'pdu_rows'
            ? JSON.stringify([...original.rows].reverse())
            : '[]',
        ],
      );
      await assertRejects(() =>
        db.tx((tx) => validateFrozenEnvelope(tx, envelope))
      );
      await assertRejects(() => retryDestination(db, 'remote.test'));
      await assertRejects(() => pruneDestination(db, 'remote.test'));
      await assertRejects(() =>
        db.tx((tx) => retireCommonsRoom(tx, '!r:local.test', 'old'))
      );
      assertEquals(
        (await db.query('SELECT state,added_ms FROM outbox')).map((
          row,
        ) => [row.state, row.added_ms]),
        [
          ['pending', 1],
          ['pending', 1],
        ],
      );
      assertEquals(
        (await db.query('SELECT 1 FROM federation_batches')).length,
        1,
      );
    });
  }
});

Deno.test('Commons receipt correction: missing projection cannot lose queue head or grant another freeze', async () => {
  await withStore(async (store) => {
    const envelope = await queue(store);
    const db = await store.server();
    const original = await frozenBatch(db, 'remote.test', true);
    assert(original);
    await db.execute(
      "DELETE FROM federation_batches WHERE destination='remote.test'",
    );
    await assertRejects(() => frozenBatch(db, 'remote.test', true));
    await assertRejects(() =>
      db.tx((tx) => protectedDeliveryRows(tx, 'remote.test'))
    );
    await assertRejects(() =>
      freezeBatch(db, 'remote.test', { ...original, txnId: 'second' })
    );
    await assertRejects(() =>
      db.tx((tx) => retireCommonsRoom(tx, '!r:local.test', 'old'))
    );
    assertEquals(
      (await db.query('SELECT state FROM outbox'))[0].state,
      'pending',
    );
    assertEquals(
      (await db.query('SELECT txn_id FROM commons_selections'))[0].txn_id,
      envelope.txnId,
    );
  });
});

Deno.test('Commons receipt correction: actual completion associations must equal immutable selection', async () => {
  await withStore(async (store) => {
    await queue(store);
    const db = await store.server();
    const original = await frozenBatch(db, 'remote.test', true);
    assert(original);
    const changed = { ...original, rows: [], sources: [] };
    await assertRejects(() =>
      db.tx((tx) => completeBatch(tx, 'remote.test', changed))
    );
    assertEquals(
      (await db.query('SELECT state FROM outbox'))[0].state,
      'pending',
    );
    assertEquals(
      (await db.query('SELECT 1 FROM federation_batches')).length,
      1,
    );
  });
});

Deno.test('Commons receipt correction: deleting an ambiguously submitted job never makes selection ungranted', async () => {
  await withStore(async (store, reopen) => {
    const envelope = await queue(store);
    const remote = edge();
    remote.ambiguous();
    let home = await coordinator(store, remote);
    const abort = new AbortController();
    const pending = home.dispatch(envelope, abort.signal).catch((error) =>
      error
    );
    await until(() => remote.submissions.length === 1);
    abort.abort();
    await pending;
    await home.stop();
    await (await store.server()).execute('DELETE FROM commons_jobs');
    store = await reopen();
    const db = await store.server();
    const signer = await testSigner(binding.home);
    let signs = 0;
    home = await coordinator(store, remote, {
      ...signer,
      sign(bytes) {
        signs++;
        return signer.sign(bytes);
      },
    });
    const secondAbort = new AbortController();
    let finished = false;
    const second = home.dispatch(envelope, secondAbort.signal).catch((error) =>
      error
    ).finally(() => {
      finished = true;
    });
    try {
      await until(() => signs > 0 || finished);
      // Join an exact dispatch attempt: a divergence rejects, old code attempts
      // signing again and waits, so cancel only after it reaches that boundary.
      secondAbort.abort();
      await second;
      assertEquals(signs, 0);
      assertEquals(remote.submissions.length, 1);
      await assertRejects(() => retryDestination(db, 'remote.test'));
      await assertRejects(() =>
        db.tx((tx) => retireCommonsRoom(tx, '!r:local.test', 'old'))
      );
      assertEquals(
        (await db.query('SELECT 1 FROM federation_batches')).length,
        1,
      );
    } finally {
      secondAbort.abort();
      await second;
      await home.stop();
    }
  });
});

Deno.test('Commons receipt correction: signing await cannot replace the exact original mixed cut', async () => {
  for (const field of ['pdu_rows', 'edu_sources']) {
    await withStore(async (store) => {
      const envelope = await queue(
        store,
        'remote.test',
        'receipt-signing',
        '!r:local.test',
        true,
        true,
      );
      const db = await store.server();
      const original = await frozenBatch(db, 'remote.test', true);
      assert(original);
      const signer = await testSigner(binding.home);
      const entered = deferred(), release = deferred();
      const remote = edge();
      const home = await coordinator(store, remote, {
        ...signer,
        async sign(bytes) {
          entered.resolve();
          await release.promise;
          return signer.sign(bytes);
        },
      });
      const pending = home.dispatch(envelope).catch((error) => error);
      try {
        await entered.promise;
        await db.execute(
          `UPDATE federation_batches SET ${field}=? WHERE destination='remote.test'`,
          [
            field === 'pdu_rows'
              ? JSON.stringify(original.rows.slice(1))
              : '[]',
          ],
        );
        release.resolve();
        assert((await pending) instanceof Error);
        assertEquals(remote.submissions, []);
        assertEquals(await db.query('SELECT 1 FROM commons_jobs'), []);
        const [receipt] = await db.query(
          'SELECT pdu_rows,edu_sources,prepared_digest FROM commons_selections',
        );
        assertEquals(JSON.parse(String(receipt.pdu_rows)), original.rows);
        assertEquals(JSON.parse(String(receipt.edu_sources)), original.sources);
        assertEquals(receipt.prepared_digest, null);
        await assertRejects(() =>
          db.tx((tx) => retireCommonsRoom(tx, '!r:local.test', 'old'))
        );
      } finally {
        release.resolve();
        await pending;
        await home.stop();
      }
    });
  }
});

Deno.test('Commons receipt correction: freeze snapshots caller values and only exact ungranted retirement releases its receipt', async () => {
  await withStore(async (store) => {
    const envelope = await queue(store);
    const db = await store.server();
    const original = await frozenBatch(db, 'remote.test', true);
    assert(original);
    await assertRejects(() =>
      db.tx((tx) => retireCommonsRoom(tx, '!r:local.test', null))
    );
    assertEquals(
      (await db.query('SELECT 1 FROM federation_batches')).length,
      1,
    );
    // A rolled-back preparation leaves precisely the first-signing state.
    await assertRejects(() =>
      db.tx(async (tx) => {
        await tx.execute(
          "UPDATE commons_selections SET prepared_digest='interrupted'",
        );
        throw new Error('interrupted preparation');
      })
    );
    assertEquals(
      (await db.query('SELECT prepared_digest FROM commons_selections'))[0]
        .prepared_digest,
      null,
    );
    await db.tx((tx) => retireCommonsRoom(tx, '!r:local.test', 'old'));
    assertEquals(await db.query('SELECT 1 FROM commons_selections'), []);
    const selected = { ...original, txnId: 'fresh-cut' };
    const expected = structuredClone(selected);
    const pending = freezeBatch(db, 'remote.test', selected);
    selected.body = 'mutated';
    selected.rows = [];
    selected.sources = [];
    assert(await pending);
    assertEquals(await frozenBatch(db, 'remote.test', true), expected);
    const remote = edge();
    remote.answer();
    const home = await coordinator(store, remote);
    try {
      const exact = { ...envelope, txnId: expected.txnId };
      await home.dispatch(exact);
      const [receipt] = await db.query(
        'SELECT prepared_digest FROM commons_selections',
      );
      const [job] = await db.query('SELECT digest FROM commons_jobs');
      assertEquals(receipt.prepared_digest, job.digest);
      await assertRejects(() =>
        db.tx((tx) => retireUngrantableBatch(tx, exact))
      );
    } finally {
      await home.stop();
    }
  });
});

Deno.test('Commons wire correction: shared state validation rejects coercible JSON and validates stored verdict states', () => {
  for (const state of COMMONS_JOB_STATES) {
    assertEquals(commonsState(state, COMMONS_JOB_STATES), state);
  }
  for (
    const value of [['answered'], ['settled'], {}, 200, null, undefined, true]
  ) {
    assertEquals(commonsState(value, COMMONS_JOB_STATES), null);
    let caught: unknown;
    try {
      commonsJobResult('remote.test', value, null);
    } catch (error) {
      caught = error;
    }
    assert(caught instanceof CommonsDeliveryDivergence);
  }
});

Deno.test('Commons wire correction: malformed result states retain custody and genuine retry metadata recovers', async () => {
  for (
    const state of [
      ['answered'],
      ['settled'],
      { state: 'answered' },
      200,
      null,
      'secret-unrecognized-state',
    ]
  ) {
    await withStore(async (store) => {
      const db = await store.server();
      const envelope = await queue(
        store,
        'remote.test',
        'wire-result',
        '!wire',
        false,
        true,
      );
      const remote = edge();
      const original = remote.operations;
      remote.operations = (op, fields, signal) =>
        op === 'result'
          ? Promise.resolve({ ...fields, state, result: null })
          : original(op, fields, signal);
      const home = await coordinator(store, remote);
      const abort = new AbortController();
      const pending = home.dispatch(envelope, abort.signal).catch((error) =>
        error
      );
      try {
        await until(async () =>
          (await db.query('SELECT diagnostic FROM commons_jobs'))[0]
            ?.diagnostic === 'private-link-unavailable'
        );
        assertEquals(
          (await db.query('SELECT state,result FROM commons_jobs'))[0],
          { state: 'handed-off', result: null },
        );
        remote.operations = original;
        // Recreate with the genuine primitive, retaining the durable job.
        abort.abort();
        await pending;
        await home.stop();
        const recovering = await coordinator(store, remote);
        try {
          await recovering.ready;
          assertEquals(
            (await db.query('SELECT state FROM commons_jobs'))[0].state,
            'handed-off',
          );
          remote.answer();
          await recovering.reconcile();
          assertEquals(
            (await db.query('SELECT state FROM commons_jobs'))[0].state,
            'answered',
          );
        } finally {
          await recovering.stop();
        }
        assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 0);
        assertEquals(
          (await commonsDeliveryStatus(db, 'remote.test'))![0].pendingPdus,
          1,
        );
      } finally {
        abort.abort();
        await pending;
        await home.stop();
      }
    });
  }
});

Deno.test('Commons wire correction: malformed or contradictory settle replies retain ACK, genuine settlement recovers and status is sanitized', async () => {
  for (
    const reply of [
      { state: ['settled'], result: null },
      { state: { value: 'settled' }, result: null },
      { state: 'settled', result: { status: 200, body: { pdus: {} } } },
      { state: 'settled' },
    ]
  ) {
    await withStore(async (store) => {
      const db = await store.server();
      const envelope = await queue(
        store,
        'remote.test',
        'wire-settle',
        '!wire',
        false,
        true,
      );
      const remote = edge();
      remote.answer();
      let home = await coordinator(store, remote);
      const response = await home.dispatch(envelope);
      await db.tx(async (tx) => {
        await home.settlement(tx, envelope, response);
        await completeBatch(
          tx,
          'remote.test',
          await validateFrozenEnvelope(tx, envelope),
        );
        await recordSuccess(tx, 'remote.test');
      });
      await home.stop();
      const original = remote.operations;
      remote.operations = (op, fields, signal) =>
        op === 'settle'
          ? Promise.resolve({ ...fields, ...reply })
          : original(op, fields, signal);
      home = await coordinator(store, remote);
      try {
        await home.ready;
        assertEquals(
          (await db.query('SELECT state FROM commons_jobs'))[0].state,
          'settled-awaiting-ack',
        );
        assertEquals(
          (await commonsDeliveryStatus(db, 'remote.test'))![0].jobs[0]
            .pendingAck,
          true,
        );
      } finally {
        await home.stop();
      }
      remote.operations = original;
      home = await coordinator(store, remote);
      try {
        await home.ready;
        assertEquals(
          (await db.query('SELECT state FROM commons_jobs'))[0].state,
          'acknowledged',
        );
        assertEquals(remote.submissions.length, 1);
        assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 1);
        await db.execute(
          "UPDATE commons_jobs SET state='secret-unrecognized-state',diagnostic='private-secret'",
        );
        const status = await commonsDeliveryStatus(db, 'remote.test');
        assertEquals(status![0].divergence, 'local-delivery-divergence');
        assert(!JSON.stringify(status).includes('secret'));
      } finally {
        await home.stop();
      }
    });
  }
});

Deno.test('Commons wire correction: genuine pending and refusal status metadata is accepted without peer backoff', async () => {
  for (const state of ['pending', 'refused']) {
    await withStore(async (store) => {
      const db = await store.server();
      const envelope = await queue(
        store,
        'remote.test',
        'wire-metadata',
        '!wire',
        false,
        true,
      );
      const remote = edge();
      const original = remote.operations;
      let answered = false;
      remote.operations = (op, fields, signal) => {
        if (op === 'result' && !answered) {
          return Promise.resolve({
            ...fields,
            state,
            result: { status: state === 'pending' ? 503 : 403 },
          });
        }
        return original(op, fields, signal);
      };
      const home = await coordinator(store, remote);
      const abort = new AbortController();
      const pending = home.dispatch(envelope, abort.signal).catch((error) =>
        error
      );
      try {
        await until(async () => {
          const [job] = await db.query(
            'SELECT state,diagnostic FROM commons_jobs',
          );
          return state === 'pending'
            ? job?.state === 'handed-off'
            : job?.state === 'refused';
        });
        const [job] = await db.query('SELECT diagnostic FROM commons_jobs');
        assertEquals(
          job.diagnostic,
          state === 'pending' ? null : 'remote-refused',
        );
        if (state === 'pending') {
          answered = true;
          remote.answer();
          await home.reconcile();
          assertEquals(await pending, {
            pdus: { '$one': { error: 'refused event' } },
          });
        }
        assertEquals(remote.submissions.length, 1);
        assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 0);
      } finally {
        abort.abort();
        await pending;
        await home.stop();
      }
    });
  }
});

/** Two selected identities and one valid spare in each queue family. */
async function mixedOwnershipCut(store: Store) {
  const db = await store.server();
  const fixture = await commonsFixture();
  const now = Date.now();
  await db.tx(async (tx) => {
    for (let i = 1; i <= 3; i++) {
      await tx.execute(
        "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!mixed',?,'remote.test',?,'pending',?)",
        [-i, '$mixed' + i, now],
      );
      await enqueueEdu(tx, 'mixed-edu' + i, 'remote.test', 'm.test', { i });
    }
  });
  const cut = await commonsOutboxCut(db, 'remote.test', now, 'restore');
  assert(cut);
  const all = await outboxDue(db, 'remote.test', now, 50, 'restore', cut);
  const batch = {
    txnId: 'mixed-owner',
    body: encodeEnvelope(
      binding.home,
      now,
      all.slice(0, 2).map((row) =>
        transactionPdu({
          ...fixture.pdu,
          room_id: row.room,
          event_id: row.event,
        })
      ),
      [
        { edu_type: 'm.test', content: { i: 1 } },
        { edu_type: 'm.test', content: { i: 2 } },
      ],
    ),
    rows: all.slice(0, 2),
    sources: ['mixed-edu1', 'mixed-edu2'],
  };
  assert(await freezeBatch(db, 'remote.test', batch));
  return {
    batch,
    spare: all[2],
    envelope: {
      destination: 'remote.test',
      txnId: batch.txnId,
      body: batch.body,
    },
  };
}

Deno.test('Commons final coverage: valid pending identities cannot substitute or reorder ownership across signing, preparation and completion', async () => {
  for (const stage of ['signing', 'prepared', 'completion']) {
    for (const field of ['pdu_rows', 'edu_sources']) {
      for (const change of ['substitute', 'reorder']) {
        await withStore(async (store) => {
          const db = await store.server();
          const { batch, spare, envelope } = await mixedOwnershipCut(store);
          const changed = {
            ...batch,
            rows: field === 'pdu_rows'
              ? change === 'reorder'
                ? [...batch.rows].reverse()
                : [spare, batch.rows[1]]
              : batch.rows,
            sources: field === 'edu_sources'
              ? change === 'reorder'
                ? [...batch.sources].reverse()
                : ['mixed-edu3', batch.sources[1]]
              : batch.sources,
          };
          const remote = edge();
          if (stage === 'completion') remote.answer();
          else remote.ambiguous();
          const signer = await testSigner(binding.home);
          const entered = deferred(), release = deferred();
          const home = await coordinator(
            store,
            remote,
            stage === 'signing'
              ? {
                ...signer,
                async sign(bytes) {
                  entered.resolve();
                  await release.promise;
                  return signer.sign(bytes);
                },
              }
              : signer,
          );
          const abort = new AbortController();
          const pending = home.dispatch(envelope, abort.signal).catch((error) =>
            error
          );
          try {
            if (stage === 'signing') await entered.promise;
            else if (stage === 'prepared') {
              await until(() => remote.submissions.length === 1);
              abort.abort();
              await pending;
            } else {
              const verdict = await pending;
              assert(!(verdict instanceof Error));
              await assertRejects(() =>
                db.tx(async (tx) => {
                  await home.settlement(tx, envelope, verdict);
                  await completeBatch(tx, 'remote.test', changed);
                  await recordSuccess(tx, 'remote.test');
                }), CommonsDeliveryDivergence);
              assertEquals(
                (await db.query('SELECT state FROM commons_jobs'))[0].state,
                'answered',
              );
            }
            await db.execute(
              `UPDATE federation_batches SET ${field}=? WHERE destination='remote.test'`,
              [JSON.stringify(
                field === 'pdu_rows' ? changed.rows : changed.sources,
              )],
            );
            if (stage === 'signing') {
              release.resolve();
              assert((await pending) instanceof CommonsDeliveryDivergence);
              assertEquals(remote.submissions.length, 0);
              assertEquals(await db.query('SELECT 1 FROM commons_jobs'), []);
            } else if (stage === 'prepared') {
              await home.reconcile();
              assertEquals(remote.submissions.length, 1);
              assertEquals(
                (await commonsDeliveryStatus(db, 'remote.test'))![0].divergence,
                'local-delivery-divergence',
              );
            } else {
              await assertRejects(() =>
                db.tx(async (tx) => {
                  await home.settlement(tx, envelope, {
                    pdus: { '$one': { error: 'refused event' } },
                  });
                  await completeBatch(tx, 'remote.test', batch);
                }), CommonsDeliveryDivergence);
            }
            await assertRejects(
              () => retryDestination(db, 'remote.test'),
              CommonsDeliveryDivergence,
            );
            await assertRejects(
              () => pruneDestination(db, 'remote.test'),
              CommonsDeliveryDivergence,
            );
            await assertRejects(
              () => db.tx((tx) => retireCommonsRoom(tx, '!mixed', 'old')),
              CommonsDeliveryDivergence,
            );
            assertEquals(
              (await db.query(
                "SELECT COUNT(*) AS n FROM outbox WHERE state='pending'",
              ))[0].n,
              3,
            );
            assertEquals(
              (await db.query(
                "SELECT COUNT(*) AS n FROM edu_outbox WHERE state='pending'",
              ))[0].n,
              3,
            );
            assertEquals(
              (await peerStatus(db, 'remote.test')).attemptsTotal,
              0,
            );
          } finally {
            release.resolve();
            abort.abort();
            await pending;
            await home.stop();
          }
        });
      }
    }
  }
});

Deno.test('Commons final coverage: mutation and block during replay digest recheck the final grant cut', async () => {
  for (const interposition of ['ownership', 'block']) {
    await withStore(async (store) => {
      const remote = edge();
      await prepareAmbiguous(store, remote);
      const db = await store.server();
      const original = await frozenBatch(db, 'remote.test', true);
      assert(original);
      const signer = await testSigner(binding.home);
      const digest = crypto.subtle.digest;
      const entered = deferred(), release = deferred();
      let intercepted = false, signs = 0;
      Reflect.set(
        crypto.subtle,
        'digest',
        async function heldDigest(...args: Parameters<SubtleCrypto['digest']>) {
          if (!intercepted) {
            intercepted = true;
            entered.resolve();
            await release.promise;
          }
          return Reflect.apply(digest, crypto.subtle, args);
        },
      );
      const calls: string[] = [];
      const operations = remote.operations;
      remote.operations = (op, fields, signal) => {
        calls.push(op);
        return operations(op, fields, signal);
      };
      const home = await coordinator(store, remote, {
        ...signer,
        sign(bytes) {
          signs++;
          return signer.sign(bytes);
        },
      });
      try {
        await entered.promise;
        if (interposition === 'ownership') {
          await db.execute(
            "UPDATE federation_batches SET pdu_rows=? WHERE destination='remote.test'",
            [JSON.stringify([...original.rows].reverse())],
          );
        } else {
          await db.execute(
            "INSERT INTO federation_blocks(pattern,added_ms) VALUES('remote.test',1)",
          );
        }
        release.resolve();
        await home.ready;
        assertEquals(remote.submissions.length, 1);
        assertEquals(signs, 0);
        if (interposition === 'ownership') {
          assertEquals(calls, []);
          assertEquals(
            (await commonsDeliveryStatus(db, 'remote.test'))![0].divergence,
            'local-delivery-divergence',
          );
        } else {
          assertEquals(calls, ['result']);
          await db.execute('DELETE FROM federation_blocks');
          // The read found existing custody; even unblock must not resubmit.
          remote.answer();
          await home.reconcile();
          assertEquals(remote.submissions.length, 1);
          assertEquals(
            (await db.query('SELECT state FROM commons_jobs'))[0].state,
            'answered',
          );
        }
        assertEquals(
          (await db.query(
            "SELECT COUNT(*) AS n FROM outbox WHERE state='pending'",
          ))[0].n,
          2,
        );
        assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 0);
      } finally {
        release.resolve();
        Reflect.set(crypto.subtle, 'digest', digest);
        await home.stop();
      }
    });
  }
});

async function prepareAmbiguous(
  store: Store,
  remote: ReturnType<typeof edge>,
  id = 'replay',
) {
  const envelope = await queue(
    store,
    'remote.test',
    id,
    '!r:local.test',
    true,
    true,
  );
  remote.ambiguous();
  const home = await coordinator(store, remote);
  const abort = new AbortController();
  const pending = home.dispatch(envelope, abort.signal).catch((error) => error);
  try {
    await until(() => remote.submissions.length === 1);
  } finally {
    abort.abort();
    await pending;
    await home.stop();
  }
  return envelope;
}

Deno.test('Commons replay correction: corrupt prepared identities and missing ownership park on startup before private calls', async () => {
  for (
    const corruption of [
      'digest',
      'typed-job',
      'pdu_rows',
      'edu_sources',
      'malformed-projection',
      'batch',
      'receipt',
      'both-projections',
    ]
  ) {
    await withStore(async (store, reopen) => {
      const remote = edge();
      await prepareAmbiguous(store, remote);
      const db = await store.server();
      if (corruption === 'digest') {
        await db.execute("UPDATE commons_jobs SET digest='wrong'");
      } else if (corruption === 'typed-job') {
        const [row] = await db.query('SELECT job FROM commons_jobs');
        const job = JSON.parse(String(row.job));
        job.uri = '/not-the-transaction';
        const digest = await signedJobDigest(job);
        await db.execute('UPDATE commons_jobs SET job=?,digest=?', [
          JSON.stringify(job),
          digest,
        ]);
        await db.execute('UPDATE commons_selections SET prepared_digest=?', [
          digest,
        ]);
      } else if (corruption === 'malformed-projection') {
        await db.execute("UPDATE federation_batches SET pdu_rows='not-json'");
      } else if (corruption === 'batch' || corruption === 'both-projections') {
        await db.execute('DELETE FROM federation_batches');
        if (corruption === 'both-projections') {
          await db.execute('DELETE FROM commons_jobs');
        }
      } else if (corruption === 'receipt') {
        await db.execute('DELETE FROM commons_selections');
      } else {
        await db.execute(`UPDATE federation_batches SET ${corruption}='[]'`);
      }
      store = await reopen();
      const calls: string[] = [];
      remote.operations = (op) => {
        calls.push(op);
        return Promise.reject(new Error('must not call a divergent owner'));
      };
      const home = await coordinator(store, remote);
      try {
        await home.ready;
        await home.reconcile();
        assertEquals(calls, []);
        const status = (await commonsDeliveryStatus(
          await store.server(),
          'remote.test',
        ))![0];
        assertEquals(status.divergence, 'local-delivery-divergence');
        assertEquals(
          (await peerStatus(await store.server(), 'remote.test')).failures,
          0,
        );
        const reopened = await store.server();
        await assertRejects(() => retryDestination(reopened, 'remote.test'));
      } finally {
        await home.stop();
      }
    });
  }
});

Deno.test('Commons replay correction: block during signing and startup forbids new submit but preserves exact result and ACK recovery', async () => {
  await withStore(async (store, reopen) => {
    const envelope = await queue(
      store,
      'remote.test',
      'blocked',
      '!r:local.test',
      false,
      true,
    );
    let db = await store.server();
    const signer = await testSigner(binding.home);
    const entered = deferred(), release = deferred();
    const remote = edge();
    const calls: string[] = [];
    const original = remote.operations;
    remote.operations = (op, fields, signal) => {
      calls.push(op);
      if (op === 'result' && !remote.jobs.has('blocked')) {
        return Promise.resolve({
          ...fields,
          digest: 'unknown',
          state: 'pending',
        });
      }
      return original(op, fields, signal);
    };
    let home = await coordinator(store, remote, {
      ...signer,
      async sign(bytes) {
        entered.resolve();
        await release.promise;
        return signer.sign(bytes);
      },
    });
    const abort = new AbortController();
    const pending = home.dispatch(envelope, abort.signal).catch((error) =>
      error
    );
    try {
      await entered.promise;
      await db.execute(
        "INSERT INTO federation_blocks(pattern,added_ms) VALUES('remote.test',1)",
      );
      release.resolve();
      await until(() => calls.length > 0);
      assertEquals(remote.submissions, []);
    } finally {
      release.resolve();
      abort.abort();
      await pending;
      await home.stop();
    }
    store = await reopen();
    db = await store.server();
    home = await coordinator(store, remote);
    try {
      await home.ready;
      assertEquals(remote.submissions, []);
      assertEquals(
        (await db.query('SELECT state FROM commons_jobs'))[0].state,
        'prepared',
      );
      const [prepared] = await db.query('SELECT job,digest FROM commons_jobs');
      await db.execute('DELETE FROM federation_blocks');
      remote.ambiguous();
      await home.reconcile();
      assertEquals(remote.submissions.length, 1);
      assertEquals(
        JSON.parse(remote.submissions[0]).job,
        JSON.parse(String(prepared.job)),
      );
      await db.execute(
        "INSERT INTO federation_blocks(pattern,added_ms) VALUES('remote.test',1)",
      );
      remote.answer();
      await home.reconcile();
      assertEquals(remote.submissions.length, 1);
      const response = await home.dispatch(envelope);
      await db.tx(async (tx) => {
        await home.settlement(tx, envelope, response);
        await completeBatch(
          tx,
          'remote.test',
          await validateFrozenEnvelope(tx, envelope),
        );
      });
      await home.reconcile();
      assertEquals(
        (await db.query('SELECT state FROM commons_jobs'))[0].state,
        'acknowledged',
      );
      assertEquals(
        (await db.query('SELECT state FROM outbox'))[0].state,
        'sent',
      );
      assertEquals(remote.submissions.length, 1);
    } finally {
      await home.stop();
    }
  });
});

Deno.test('Commons replay correction: effective bulk budget and exact escaped private wrapper fence restart submission', async () => {
  for (const budget of ['bulk', 'wrapper']) {
    await withStore(async (store) => {
      const remote = edge();
      await prepareAmbiguous(store, remote);
      const exact = new TextEncoder().encode(remote.submissions[0]).length;
      if (budget === 'bulk') {
        setConfigForTests({
          federation: { bulkmaxbytes: 1, refusedmillihours: 1 },
        });
      }
      const home = commonsHomeSender({
        db: await store.server(),
        binding,
        signer: await testSigner(binding.home),
        operations: remote.operations,
        transactionBytes: 1024 * 1024,
        privateBytes: budget === 'wrapper' ? exact - 1 : 8 * 1024 * 1024,
      });
      try {
        await home.ready;
        assertEquals(remote.submissions.length, 1);
        assertEquals(
          (await (await store.server()).query(
            'SELECT diagnostic FROM commons_jobs',
          ))[0].diagnostic,
          'transaction-capacity-mismatch',
        );
      } finally {
        await home.stop();
      }
    });
  }
});

Deno.test('Commons replay correction: divergent destination does not block healthy live settlement or an earlier ACK', async () => {
  await withStore(async (store, reopen) => {
    const remote = edge();
    const envelope = await prepareAmbiguous(store, remote, 'earlier');
    remote.answer();
    let home = await coordinator(store, remote);
    let db = await store.server();
    await home.ready;
    const response = await home.dispatch(envelope);
    await db.tx(async (tx) => {
      await home.settlement(tx, envelope, response);
      await completeBatch(
        tx,
        'remote.test',
        await validateFrozenEnvelope(tx, envelope),
      );
    });
    await home.stop();
    await queue(
      store,
      'remote.test',
      'broken',
      '!broken:local.test',
      false,
      true,
    );
    await db.execute('DELETE FROM federation_batches');
    await queue(
      store,
      'other.test',
      'healthy',
      '!healthy:local.test',
      false,
      true,
    );
    store = await reopen();
    db = await store.server();
    home = await coordinator(store, remote);
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      dispatch: home.dispatch,
      settlement: home.settlement,
    });
    try {
      await home.ready;
      await until(async () =>
        (await db.query(
          "SELECT state FROM outbox WHERE destination='other.test'",
        ))[0].state === 'sent'
      );
      await home.reconcile();
      const status = await commonsDeliveryStatus(db, 'remote.test');
      assertEquals(status![0].divergence, 'local-delivery-divergence');
      assertEquals(
        (await db.query(
          "SELECT state FROM commons_jobs WHERE txn_id='earlier'",
        ))[0].state,
        'acknowledged',
      );
      assertEquals(
        (await db.query("SELECT state FROM outbox WHERE event='$broken'"))[0]
          .state,
        'pending',
      );
      assertEquals(remote.submissions.map((s) => JSON.parse(s).job.txnId), [
        'earlier',
        'earlier',
        'healthy',
      ]);
    } finally {
      await sender.stop();
      await home.stop();
    }
  });
});

Deno.test('Commons lifecycle: digest interleaving accepts only exact concurrent local completion', async () => {
  for (
    const change of [
      'completion',
      'newer',
      'verdict',
      'bytes',
      'residual',
      'history',
    ]
  ) {
    await withStore(async (store) => {
      const db = await store.server(), remote = edge();
      let acks = 0;
      const operations = remote.operations;
      remote.operations = (op, fields, signal) => {
        if (op === 'settle') acks++;
        return operations(op, fields, signal);
      };
      remote.answer();
      const envelope = await queue(store);
      const home = await coordinator(store, remote);
      await home.ready;
      const response = await home.dispatch(envelope);
      await db.execute('UPDATE commons_jobs SET refused_attempt=4');
      const digest = crypto.subtle.digest;
      const entered = deferred(), release = deferred();
      let first = true;
      Reflect.set(crypto.subtle, 'digest', async function interleavedDigest(
        ...args: Parameters<SubtleCrypto['digest']>
      ) {
        if (first) {
          first = false;
          entered.resolve();
          await release.promise;
        }
        return Reflect.apply(digest, crypto.subtle, args);
      });
      const reconciliation = home.reconcile();
      try {
        await entered.promise;
        await db.tx(async (tx) => {
          await home.settlement(tx, envelope, response);
          await completeBatch(
            tx,
            envelope.destination,
            await validateFrozenEnvelope(tx, envelope),
          );
          await recordSuccess(tx, envelope.destination);
        });
        if (change === 'verdict') {
          await db.execute('UPDATE commons_jobs SET result=?', [
            JSON.stringify({ status: 200, body: { pdus: {} } }),
          ]);
        } else if (change === 'bytes') {
          await db.execute("UPDATE commons_jobs SET job=' '||job");
        } else if (change === 'newer') {
          await queue(store, 'remote.test', 'newer', '!newer');
          await db.execute("UPDATE commons_selections SET digest='corrupt'");
        } else if (change === 'history') {
          await db.execute('UPDATE commons_jobs SET refused_attempt=5');
        } else if (change === 'residual') {
          await db.execute(
            'INSERT INTO federation_batches(destination,txn_id,body,pdu_rows,edu_sources) VALUES(?,?,?,?,?)',
            [envelope.destination, envelope.txnId, envelope.body, '[]', '[]'],
          );
        }
        release.resolve();
        await reconciliation;
        assertEquals(
          await db.query('SELECT status FROM commons_delivery_status'),
          change === 'completion' || change === 'newer'
            ? []
            : [{ status: 'local-delivery-divergence' }],
        );
        assertEquals(
          (await commonsDeliveryStatus(db, envelope.destination))![0]
            .divergence,
          change === 'completion' ? null : 'local-delivery-divergence',
        );
        assertEquals(
          (await db.query('SELECT state FROM commons_jobs'))[0].state,
          'settled-awaiting-ack',
        );
        assertEquals(acks, 0);
        if (change === 'completion' || change === 'newer') {
          await home.reconcile();
          assertEquals(
            (await db.query('SELECT state FROM commons_jobs'))[0].state,
            'acknowledged',
          );
          assertEquals(acks, 1);
          assertEquals(
            (await peerStatus(db, envelope.destination)).attemptsTotal,
            1,
          );
          assertEquals(remote.submissions.length, 1);
        }
      } finally {
        release.resolve();
        Reflect.set(crypto.subtle, 'digest', digest);
        await home.stop();
        await reconciliation;
      }
    });
  }
});

Deno.test('Commons lifecycle: pending ACK uses its own proof despite corrupt siblings in either order', async () => {
  for (const sibling of ['aaa', 'zzz']) {
    await withStore(async (store) => {
      const db = await store.server(), remote = edge();
      remote.answer();
      const envelope = await queue(store, 'remote.test', 'middle');
      const home = await coordinator(store, remote);
      try {
        await home.ready;
        const response = await home.dispatch(envelope);
        await db.tx(async (tx) => {
          await home.settlement(tx, envelope, response);
          await completeBatch(
            tx,
            envelope.destination,
            await validateFrozenEnvelope(tx, envelope),
          );
        });
        await db.execute(
          'INSERT INTO commons_jobs(destination,txn_id,generation,job,digest,state,result,diagnostic,refused_attempt,resume_attempt) SELECT destination,?,generation,job,digest,state,?,diagnostic,refused_attempt,resume_attempt FROM commons_jobs WHERE txn_id=?',
          [sibling, '{}', 'middle'],
        );
        await queue(store, 'remote.test', 'later', '!later');
        await db.execute("UPDATE commons_selections SET digest='broken'");
        const status = (await commonsDeliveryStatus(db, 'remote.test'))![0];
        assertEquals(status.divergence, 'local-delivery-divergence');
        assertEquals(
          status.jobs.find((job) => job.txnId === 'middle')!.pendingAck,
          true,
        );
        assertEquals(
          status.jobs.find((job) => job.txnId === sibling)!.pendingAck,
          false,
        );
        await home.reconcile();
        assertEquals(
          (await db.query(
            "SELECT state FROM commons_jobs WHERE txn_id='middle'",
          ))[0].state,
          'acknowledged',
        );
        assertEquals(
          (await db.query('SELECT state FROM commons_jobs WHERE txn_id=?', [
            sibling,
          ]))[0].state,
          'settled-awaiting-ack',
        );
      } finally {
        await home.stop();
      }
    });
  }
});

Deno.test('Commons lifecycle: lower budget resumes existing verdicts and ambiguous lookup without a grant', async () => {
  for (
    const state of [
      'answered',
      'handed-off',
      'prepared',
      'unavailable',
      'pending',
      'refused',
    ]
  ) {
    await withStore(async (store, reopen) => {
      const remote = edge();
      await prepareAmbiguous(store, remote);
      store = await reopen();
      const db = await store.server();
      if (state === 'handed-off') {
        await db.execute("UPDATE commons_jobs SET state='handed-off'");
      }
      if (state === 'answered') {
        await db.execute("UPDATE commons_jobs SET state='answered',result=?", [
          JSON.stringify({ status: 200, body: { pdus: {} } }),
        ]);
      }
      const observed = committedCapacityHistory(db);
      const operations = remote.operations;
      const calls: string[] = [];
      let recovered = false;
      remote.operations = (op, fields, signal) => {
        calls.push(op);
        if (state === 'unavailable' && !recovered && op === 'result') {
          throw new Error('unavailable');
        }
        return operations(op, fields, signal);
      };
      if (state !== 'pending') remote.answer();
      if (state === 'refused') remote.refuse();
      const signer = await testSigner(binding.home);
      const home = commonsHomeSender({
        db,
        binding,
        signer,
        operations: remote.operations,
        transactionBytes: 16,
        privateBytes: 8 * 1024 * 1024,
      });
      await home.ready;
      let intents = 0;
      const sender = startSender({
        store,
        signer,
        transactionBytes: 16,
        dispatch: home.dispatch,
        settlement: home.settlement,
      });
      sender.setIntentProvider(async () => {
        const [job] = await db.query(
          "SELECT state FROM commons_jobs WHERE txn_id='replay'",
        );
        if (
          job.state !== 'settled-awaiting-ack' && job.state !== 'acknowledged'
        ) intents++;
        return null;
      });
      try {
        if (
          state === 'unavailable' || state === 'pending' || state === 'refused'
        ) {
          await until(async () =>
            (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity !==
              null
          );
          assertEquals(
            (await db.query('SELECT state FROM commons_jobs'))[0].state,
            state === 'refused' ? 'refused' : 'prepared',
          );
          assertEquals(
            (await db.query(
              "SELECT COUNT(*) AS n FROM outbox WHERE state='pending'",
            ))[0].n,
            2,
          );
          assertEquals(calls.filter((op) => op === 'submit'), []);
          assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 0);
          if (state !== 'refused') {
            recovered = true;
            remote.answer();
            // Reconciliation wakes the already parked dispatch. No new sender
            // wake, grant, capacity repair or restart is needed for settlement.
            await home.reconcile();
            await until(async () =>
              (await db.query('SELECT state FROM commons_jobs'))[0].state ===
                'settled-awaiting-ack'
            );
            await home.reconcile();
            assertEquals(
              (await db.query('SELECT state FROM commons_jobs'))[0].state,
              'acknowledged',
            );
            assertEquals(
              (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
              null,
            );
            assertEquals(remote.submissions.length, 1);
            assertEquals(
              (await peerStatus(db, 'remote.test')).attemptsTotal,
              1,
            );
          }
        } else {
          await until(async () =>
            (await db.query('SELECT state FROM commons_jobs'))[0].state ===
              'settled-awaiting-ack'
          );
          await home.reconcile();
          assertEquals(
            (await db.query('SELECT state FROM commons_jobs'))[0].state,
            'acknowledged',
          );
          assertEquals(remote.submissions.length, 1);
          assertEquals(
            (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
            null,
          );
          assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 1);
          if (state === 'answered') assertEquals(intents, 0);
          // Repair capacity and prove the following transaction is not stranded.
          await sender.stop();
          await home.stop();
          await db.tx((tx) =>
            enqueueEdu(tx, 'following', 'remote.test', 'm.test', {})
          );
          const next = await coordinator(store, remote);
          await next.ready;
          const following = startSender({
            store,
            signer,
            dispatch: next.dispatch,
            settlement: next.settlement,
          });
          try {
            await until(async () =>
              (await db.query(
                "SELECT state FROM edu_outbox WHERE source='following'",
              ))[0].state === 'sent'
            );
            assertEquals(
              (await peerStatus(db, 'remote.test')).attemptsTotal,
              2,
            );
            assertEquals(remote.submissions.length, 2);
          } finally {
            await following.stop();
            await next.stop();
          }
        }
      } finally {
        await sender.stop();
        await home.stop();
        observed.restore();
      }
      assert(
        observed.history.some((point) => point.txnId === 'replay'),
      );
      assertEquals(
        observed.history.filter((point) =>
          point.txnId === 'replay' &&
          ['handed-off', 'answered', 'settled-awaiting-ack', 'acknowledged']
            .includes(point.state) &&
          point.capacity === 'transaction-capacity-mismatch'
        ),
        [],
      );
    });
  }
});

Deno.test('Commons lifecycle: confirmed custody clears prior capacity in its own commit', async () => {
  await withStore(async (store) => {
    const db = await store.server(), remote = edge();
    await prepareAmbiguous(store, remote);
    await recordDeliveryCapacity(db, 'remote.test', true);
    const observed = committedCapacityHistory(db);
    const home = await coordinator(store, remote);
    try {
      await home.ready;
      assertEquals(
        (await db.query('SELECT state FROM commons_jobs'))[0].state,
        'handed-off',
      );
      assertEquals(
        (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
        null,
      );
      assert(observed.history.some((point) => point.state === 'handed-off'));
      assertEquals(
        observed.history.filter((point) =>
          point.state === 'handed-off' && point.capacity !== null
        ),
        [],
      );
    } finally {
      await home.stop();
      observed.restore();
    }
  });
});

Deno.test('Commons lifecycle: older ACK preserves a later capacity hold', async () => {
  await withStore(async (store) => {
    const db = await store.server(), remote = edge();
    const envelope = await queue(store, 'remote.test', 'earlier');
    remote.answer();
    const first = await coordinator(store, remote);
    try {
      await first.ready;
      const response = await first.dispatch(envelope);
      await db.tx(async (tx) => {
        await first.settlement(tx, envelope, response);
        await completeBatch(
          tx,
          envelope.destination,
          await validateFrozenEnvelope(tx, envelope),
        );
      });
    } finally {
      await first.stop();
    }
    const later = await queue(store, 'remote.test', 'later', '!later');
    const pending = edge();
    pending.loseAck();
    const home = commonsHomeSender({
      db,
      binding,
      signer: await testSigner(binding.home),
      operations: pending.operations,
      transactionBytes: 16,
      privateBytes: 8388608,
    });
    await home.ready;
    const abort = new AbortController();
    const dispatching = home.dispatch(later, abort.signal).catch((error) =>
      error
    );
    await until(async () =>
      (await db.query(
        "SELECT diagnostic FROM commons_jobs WHERE txn_id='later'",
      ))[0]?.diagnostic === 'transaction-capacity-mismatch'
    );
    abort.abort();
    await dispatching;
    await recordDeliveryCapacity(db, 'remote.test', true);
    const observed = committedCapacityHistory(db);
    try {
      await home.reconcile();
      assertEquals(
        (await db.query(
          "SELECT state FROM commons_jobs WHERE txn_id='earlier'",
        ))[0].state,
        'acknowledged',
      );
      assertEquals(
        (await db.query(
          "SELECT state FROM commons_jobs WHERE txn_id='later'",
        ))[0].state,
        'prepared',
      );
      const acknowledged = observed.history.filter((point) =>
        point.txnId === 'earlier' && point.state === 'acknowledged'
      );
      assert(acknowledged.length > 0);
      assert(
        acknowledged.every((point) =>
          point.capacity === 'transaction-capacity-mismatch'
        ),
      );
      assertEquals(pending.submissions.length, 0);
    } finally {
      await home.stop();
      observed.restore();
    }
  });
});

Deno.test('Commons lifecycle: retirement retries preserve original generation across rollback and unlink', async () => {
  for (const failure of ['rollback', 'unlink', 'repeat']) {
    await withStore(async (store, reopen) => {
      const db = await store.server(), roomId = '!drop:local.test';
      const { room } = await genesis(store, {
        roomId,
        signer: await testSigner(binding.home),
      });
      const generation = (await room.tx((tx) =>
        tx.completion.state()
      )).generation;
      const envelope = await queue(store, 'remote.test', 'drop', roomId);
      const remote = edge();
      remote.answer();
      const home = await coordinator(store, remote);
      const removal = { why: 'test removal', intents: [] };
      const position = await room.tx((tx) =>
        tx.changes.append('drop', null, removal)
      );
      const remove = store.removeRoom.bind(store);
      try {
        await home.ready;
        const response = await home.dispatch(envelope);
        if (failure === 'rollback') {
          await db.exec(
            "CREATE TRIGGER fail_drop BEFORE DELETE ON outbox BEGIN SELECT RAISE(ABORT,'stop removal'); END",
          );
          await assertRejects(
            () => finishRoomRemoval(store, roomId, removal, position),
            Error,
            'stop removal',
          );
          await db.exec('DROP TRIGGER fail_drop');
          assertEquals(
            await db.query('SELECT * FROM commons_retired_rows'),
            [],
          );
        } else if (failure === 'unlink') {
          store.removeRoom = () => Promise.reject(new Error('unlink failure'));
          await assertRejects(
            () => finishRoomRemoval(store, roomId, removal, position),
            Error,
            'unlink failure',
          );
          store.removeRoom = remove;
        } else {
          await finishRoomRemoval(store, roomId, removal, position);
        }
        if (failure !== 'repeat') {
          assertEquals(await store.roomRetired(roomId), true);
          await assertRejects(
            () => openRoom(store, roomId),
            Deno.errors.NotFound,
          );
        }
        await finishRoomRemoval(store, roomId, removal, null);
        assertEquals(
          await db.query('SELECT room_generation FROM commons_retired_rows'),
          [{ room_generation: generation }],
        );
        assertEquals(await store.roomRetired(roomId), false);
        await assertRejects(
          () => openRoom(store, roomId),
          Deno.errors.NotFound,
        );
        // A completed unlink remains idempotent after reopen. A replacement
        // owns a fresh generation and is not included in the old completion.
        await home.stop();
        store = await reopen();
        await finishRoomRemoval(store, roomId, removal, null);
        const replacement = await genesis(store, {
          roomId,
          signer: await testSigner(binding.home),
        });
        const newGeneration = (await replacement.room.tx((tx) =>
          tx.completion.state()
        )).generation;
        assert(newGeneration !== generation);
        const current = await store.server();
        await current.execute(
          "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,1,'remote.test','$drop','pending',1)",
          [roomId],
        );
        await current.tx((tx) => retireCommonsRoom(tx, roomId, newGeneration));
        const next = await coordinator(store, remote);
        try {
          await next.ready;
          await current.tx(async (tx) => {
            await next.settlement(tx, envelope, response);
            await completeBatch(
              tx,
              envelope.destination,
              await validateFrozenEnvelope(tx, envelope),
            );
          });
          await next.reconcile();
          assertEquals(
            (await current.query('SELECT state FROM outbox'))[0].state,
            'pending',
          );
          assertEquals(
            (await current.query(
              'SELECT room_generation FROM commons_retired_rows',
            ))[0].room_generation,
            generation,
          );
        } finally {
          await next.stop();
        }
      } finally {
        store.removeRoom = remove;
        await home.stop();
      }
    });
  }
});

Deno.test('Commons lifecycle: retained owner requires preparation and unconfirmed work keeps intent ordering', async () => {
  await withStore(async (store) => {
    const db = await store.server(), remote = edge();
    const envelope = await queue(
      store,
      'remote.test',
      'unprepared',
      '!r',
      false,
      true,
    );
    for (const blocked of [false, true]) {
      for (const capacity of [false, true]) {
        assertEquals(
          await db.tx((tx) =>
            recoverableCommonsBatch(tx, 'remote.test', blocked, capacity)
          ),
          null,
        );
      }
    }
    const home = commonsHomeSender({
      db,
      binding,
      signer: await testSigner(binding.home),
      operations: remote.operations,
      transactionBytes: 16,
      privateBytes: 8388608,
    });
    await home.ready;
    const abort = new AbortController();
    const preparing = home.dispatch(envelope, abort.signal).catch((error) =>
      error
    );
    await until(async () =>
      (await db.query('SELECT diagnostic FROM commons_jobs'))[0]?.diagnostic ===
        'transaction-capacity-mismatch'
    );
    abort.abort();
    await preparing;
    await home.stop();
    assertEquals(remote.submissions.length, 0);
    assertEquals(
      await db.tx((tx) =>
        recoverableCommonsBatch(tx, 'remote.test', false, false)
      ),
      null,
    );
    assert(
      (await db.tx((tx) =>
        recoverableCommonsBatch(tx, 'remote.test', false, true)
      ))?.batch.txnId === envelope.txnId,
    );
    // A partial-hook sender cannot use the Commons custody bypass.
    let partialCalls = 0;
    const partial = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 16,
      dispatch: () => {
        partialCalls++;
        return Promise.reject(new Error('partial hook cannot dispatch'));
      },
    });
    try {
      await until(async () =>
        (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity !== null
      );
    } finally {
      await partial.stop();
    }
    assertEquals(partialCalls, 0);
    const order: string[] = [];
    const restarted = commonsHomeSender({
      db,
      binding,
      signer: await testSigner(binding.home),
      operations: remote.operations,
      transactionBytes: 16,
      privateBytes: 8388608,
    });
    await restarted.ready;
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 16,
      dispatch(envelope, signal) {
        order.push('dispatch');
        return restarted.dispatch(envelope, signal);
      },
      settlement: restarted.settlement,
    });
    sender.setIntentProvider(() =>
      Promise.resolve(
        order.length ? null : {
          id: 'ordinary-intent',
          run() {
            order.push('intent');
            return Promise.resolve();
          },
          failed() {
            throw new Error('intent must not fail');
          },
        },
      )
    );
    try {
      await until(() => order.includes('dispatch'));
      assertEquals(order, ['intent', 'dispatch']);
      remote.answer();
      await restarted.reconcile();
      await until(async () =>
        (await db.query('SELECT state FROM commons_jobs'))[0].state ===
          'settled-awaiting-ack'
      );
      assertEquals(remote.submissions.length, 0);
    } finally {
      await sender.stop();
      await restarted.stop();
    }
    await db.execute(
      "INSERT INTO commons_delivery_status VALUES('remote.test','local-delivery-divergence') ON CONFLICT(destination) DO UPDATE SET status=excluded.status",
    );
    await recordDeliveryCapacity(db, 'remote.test', true);
    await recordDeliveryCapacity(db, 'remote.test', false);
    assertEquals(
      (await db.query('SELECT status FROM commons_delivery_status'))[0].status,
      'local-delivery-divergence',
    );
  });
});

Deno.test('Commons lifecycle: result advancing after loop policy read is recovered at frozen budget gate', async () => {
  await withStore(async (store) => {
    const db = await store.server(), remote = edge();
    await prepareAmbiguous(store, remote);
    const home = commonsHomeSender({
      db,
      binding,
      signer: await testSigner(binding.home),
      operations: remote.operations,
      transactionBytes: 16,
      privateBytes: 8388608,
    });
    await home.ready;
    const observed = committedCapacityHistory(db);
    const query = db.query;
    let advanced = false;
    db.query = async function advanceAfterTopRead(sql, values) {
      if (!advanced && sql.includes('FROM peer_status WHERE destination')) {
        advanced = true;
        remote.answer();
        await home.reconcile();
      }
      return await query.call(this, sql, values);
    };
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 16,
      dispatch: home.dispatch,
      settlement: home.settlement,
    });
    try {
      await until(async () =>
        (await db.query('SELECT state FROM commons_jobs'))[0].state ===
          'settled-awaiting-ack'
      );
      assert(advanced);
      assertEquals(remote.submissions.length, 1);
      assertEquals(
        (await commonsDeliveryStatus(db, 'remote.test'))![0].capacity,
        null,
      );
      assertEquals((await peerStatus(db, 'remote.test')).attemptsTotal, 1);
      await home.reconcile();
      assertEquals(
        (await db.query('SELECT state FROM commons_jobs'))[0].state,
        'acknowledged',
      );
    } finally {
      await sender.stop();
      await home.stop();
      db.query = query;
      observed.restore();
    }
    assertEquals(
      observed.history.filter((point) =>
        point.capacity === 'transaction-capacity-mismatch'
      ),
      [],
    );
  });
});

Deno.test('Commons lifecycle: expiry reads only page holds and one owner per classification', async () => {
  await withStore(async (store) => {
    const db = await store.server(), fixture = await commonsFixture();
    await queue(store, 'remote.test', 'frozen', '!frozen', true, true);
    const prior = 110, fresh = 55;
    await db.tx(async (tx) => {
      for (let i = 0; i < prior + fresh; i++) {
        await tx.execute(
          "INSERT INTO outbox(room,pos,destination,event,state,added_ms,capacity_bytes) VALUES('!paged',?,'remote.test',?,'pending',1,?)",
          [i, '$page' + i, i < prior ? 10000 : null],
        );
      }
      await tx.execute(
        "INSERT INTO peer_status(destination,next_attempt_ms) VALUES('remote.test',?)",
        [Date.now() + 3600000],
      );
    });
    const original = Conn.prototype.query;
    let fullHeldScans = 0, capacityReads = 0, ownerLoads = 0, pages = 0;
    Conn.prototype.query = async function measuredQuery(sql, values) {
      const rows = await original.call(this, sql, values);
      if (sql === 'SELECT * FROM commons_selections WHERE destination=?') {
        ownerLoads++;
      }
      if (sql.startsWith('SELECT o.*,') && sql.includes('ORDER BY seq ASC')) {
        pages++;
      }
      if (
        sql.startsWith('SELECT * FROM outbox') &&
        sql.includes('capacity_bytes IS NOT NULL')
      ) {
        if (!sql.includes('(room,pos) IN')) fullHeldScans++;
        capacityReads++;
      }
      return rows;
    };
    const reads: string[] = [];
    const sender = startSender({
      store,
      signer: { serverName: binding.home },
      transactionBytes: 2000,
      publication: {
        order: 'restore',
        transactionId: () => crypto.randomUUID(),
        pdu: (_room, event) => {
          reads.push(event);
          return Promise.resolve({
            ...fixture.pdu,
            content: { body: 'x'.repeat(10000) },
          });
        },
      },
      dispatch: () => Promise.reject(new Error('backoff forbids a grant')),
    });
    try {
      await until(async () =>
        (await db.query(
          'SELECT COUNT(*) AS n FROM outbox WHERE capacity_bytes IS NOT NULL',
        ))[0].n === prior + fresh
      );
    } finally {
      await sender.stop();
      Conn.prototype.query = original;
    }
    assertEquals(reads.length, fresh);
    assertEquals(fullHeldScans, 0);
    assertEquals(capacityReads, 0);
    assert(pages >= 4);
    assertEquals(ownerLoads, fresh + pages);
    const protectedRows = await db.tx((tx) =>
      protectedDeliveryRows(tx, 'remote.test')
    );
    assertEquals(protectedRows.length, prior + fresh + 2);
    assertEquals(
      (await db.query("SELECT COUNT(*) AS n FROM outbox WHERE state='failed'"))[
        0
      ].n,
      0,
    );
  });
});

Deno.test('Commons lifecycle: only expiry pages carry exact capacity markers', async () => {
  await withStore(async (store) => {
    const db = await store.server();
    await db.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms,capacity_bytes) VALUES('!page',-1,'remote.test','$held','pending',1,10000),('!page',-2,'remote.test','$plain','pending',1,NULL)",
    );
    const now = Date.now();
    const expiry = await commonsOutboxCut(
      db,
      'remote.test',
      now,
      'expiry',
      now,
    );
    const page = await outboxDue(db, 'remote.test', now, 50, 'feed', expiry!);
    assertEquals(page.find((row) => row.event === '$held')!.capacityHeld, true);
    assert(!('capacityHeld' in page.find((row) => row.event === '$plain')!));
    const selection = await commonsOutboxCut(
      db,
      'remote.test',
      now,
      'restore',
    );
    const normal = await outboxDue(
      db,
      'remote.test',
      now,
      50,
      'restore',
      selection!,
    );
    assert(normal.every((row) => !('capacityHeld' in row)));
    assertEquals(
      page.map(deliveryRowKey).sort(),
      normal.map(deliveryRowKey).sort(),
    );
    const query = Conn.prototype.query;
    let capacityReads = 0;
    Conn.prototype.query = function countCapacityReads(sql, values) {
      if (sql.includes('capacity_bytes')) capacityReads++;
      return query.call(this, sql, values);
    };
    try {
      assertEquals(
        (await db.tx((tx) => protectedDeliveryRows(tx, 'remote.test', page)))
          .map(deliveryRowKey),
        [deliveryRowKey(page.find((row) => row.event === '$held')!)],
      );
      assertEquals(
        await db.tx((tx) => protectedDeliveryRows(tx, 'remote.test', [])),
        [],
      );
      assertEquals(capacityReads, 0);
    } finally {
      Conn.prototype.query = query;
    }
    assert(
      await freezeBatch(db, 'remote.test', {
        txnId: 'ordinary-selection',
        body: JSON.stringify({ pdus: [], edus: [] }),
        rows: normal,
        sources: [],
      }),
    );
    for (const table of ['federation_batches', 'commons_selections']) {
      assertEquals(
        JSON.parse(String(
          (await db.query(`SELECT pdu_rows FROM ${table}`))[
            0
          ].pdu_rows,
        )),
        normal,
      );
    }
  });
});

Deno.test('Commons lifecycle: keyed identity matches exact association and cannot collide on delimiters', () => {
  const row = {
    room: '!r|1',
    pos: 1,
    event: '$e',
    addedMs: 2,
    incarnation: 'old',
  };
  assert(sameDeliveryRow(row, { ...row }));
  for (
    const changed of [
      { ...row, room: '!r' },
      { ...row, pos: 2 },
      { ...row, event: '$other' },
      { ...row, addedMs: 3 },
      { ...row, incarnation: 'replacement' },
      { ...row, incarnation: undefined },
    ]
  ) {
    assert(!sameDeliveryRow(row, changed));
    assert(deliveryRowKey(row) !== deliveryRowKey(changed));
  }
  assert(
    deliveryRowKey({ ...row, room: '!r|1', event: '$e' }) !==
      deliveryRowKey({ ...row, room: '!r', event: '1|$e' }),
  );
});

Deno.test('Commons lifecycle: missing generation rejects pending or incomplete retirement proof', async () => {
  for (const damage of ['pending', 'room-proof', 'generation', 'incarnation']) {
    await withStore(async (store) => {
      const db = await store.server(), remote = edge();
      const envelope = await prepareAmbiguous(store, remote);
      await db.tx(async (tx) => {
        await retireCommonsRoom(tx, '!r:local.test', 'original');
        await tx.execute("DELETE FROM outbox WHERE room='!r:local.test'");
      });
      if (damage === 'pending') {
        await db.execute(
          "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!r:local.test',1,'remote.test','$replacement','pending',1)",
        );
      } else if (damage === 'room-proof') {
        await db.execute('DELETE FROM commons_retired_rooms');
      } else if (damage === 'generation') {
        await db.execute("UPDATE commons_retired_rows SET room_generation=''");
      } else {
        await db.execute("UPDATE commons_retired_rows SET incarnation=''");
      }
      await assertRejects(
        () => db.tx((tx) => retireCommonsRoom(tx, '!r:local.test', null)),
        CommonsDeliveryDivergence,
      );
      if (damage === 'pending') {
        // A proven old retirement must not adopt a pending replacement.
        await db.tx((tx) => validateFrozenEnvelope(tx, envelope));
      } else {
        await assertRejects(
          () => db.tx((tx) => validateFrozenEnvelope(tx, envelope)),
          CommonsDeliveryDivergence,
        );
      }
      assertEquals(
        (await db.query('SELECT state FROM commons_jobs'))[0].state,
        'prepared',
      );
    });
  }
});
