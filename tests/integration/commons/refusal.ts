// Real Home store, local operator socket and coordinator against the lab Worker.
import { assert, assertEquals } from '@std/assert';
import type { App } from '#engine/app.ts';
import {
  bindHome,
  commonsHomeSender,
  type HomeBinding,
  type PrivateOperations,
} from '#engine/commons-home/mod.ts';
import { openStore } from '#engine/store/index.ts';
import { serverSchema } from '#engine/server/schema.ts';
import {
  completeBatch,
  enqueueEdu,
  freezeBatch,
  recordDeliveryCapacity,
  recordSuccess,
  validateFrozenEnvelope,
} from '#engine/server/delivery.ts';
import { addBlock, removeBlock } from '#engine/federation/peers.ts';
import type { Signer } from '#engine/room/signer.ts';
import { startAdmin } from '#root/api/admin/index.ts';
import { adminCall } from '#tests/admin-client.ts';
import { sha256 } from '#engine/commons/job.ts';

async function eventually<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
) {
  const deadline = Date.now() + 30000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() >= deadline) {
      throw new Error('refusal recovery did not progress');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function runRefusalRecovery(deps: {
  root: string;
  binding: HomeBinding;
  signer: Signer;
  operations: PrivateOperations;
  restartWorker: (bytes: number) => Promise<void>;
  allowDelivery: () => void;
  requests: () => { txn: string; exact: string }[];
  following: { job: unknown; digest: string };
}) {
  const settings = {
    dir: deps.root + '/home',
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(settings, { schemas: { server: serverSchema } });
  let db = await store.server();
  const destination = 'b.test', txnId = 'operator-refusal';
  const envelope = {
    destination,
    txnId,
    body: JSON.stringify({
      origin: deps.binding.home,
      origin_server_ts: Date.now(),
      pdus: [],
      edus: [{ edu_type: 'm.test', content: { payload: 'é'.repeat(900) } }],
    }),
  };
  assert(new TextEncoder().encode(envelope.body).length > 1024);
  await bindHome(db, deps.binding, [destination, 'c.test']);
  await db.tx((tx) =>
    enqueueEdu(tx, 'operator-refusal-edu', destination, 'm.test', {})
  );
  assert(
    await freezeBatch(db, destination, {
      ...envelope,
      rows: [],
      sources: ['operator-refusal-edu'],
    }),
  );
  await recordDeliveryCapacity(db, 'c.test', true);
  let lose = false, resumeCalls = 0;
  const operations: PrivateOperations = async (op, fields, signal) => {
    if (op === 'resume') resumeCalls++;
    const value = await deps.operations(op, fields, signal);
    if (op === 'resume' && lose) {
      lose = false;
      // A block after the actual grant cannot revoke existing edge custody.
      await addBlock(db, destination, null);
      throw new Error('lost release response');
    }
    return value;
  };
  let home = commonsHomeSender({
    db,
    binding: deps.binding,
    signer: deps.signer,
    operations,
    transactionBytes: 1048576,
    privateBytes: 8388608,
  });
  const app = {
    server: db,
    store,
    tenant: { serverName: deps.binding.home },
    sender: null,
  } as unknown as App;
  const admin = await startAdmin(app, deps.root + '/refusal-admin.sock');
  let adminClosed = false;
  const abort = new AbortController();
  const pending = home.dispatch(envelope, abort.signal).catch((error) => error);
  try {
    const row = await eventually(async () => {
      await home.reconcile();
      return (await db.query('SELECT * FROM commons_jobs WHERE txn_id=?', [
        txnId,
      ]))[0];
    }, (row) => row?.state === 'refused');
    const attempt = Number(row.refused_attempt),
      digest = String(row.digest),
      frozen = String(row.job);
    assert(Number.isSafeInteger(attempt) && attempt > 0);
    const fields = { destination, txnId, digest, attempt };
    const identity = {
      generation: deps.binding.generation,
      destination,
      txnId,
      digest,
    };
    await deps.operations('submit', {
      generation: deps.binding.generation,
      ...deps.following,
    }, abort.signal);
    for (const op of ['retry', 'prune']) {
      assertEquals(
        (await adminCall(admin.path, 'federation-outbox/' + op, {
          destination,
        })).status,
        200,
      );
    }
    await home.reconcile();
    assertEquals(
      deps.requests().filter((request) => request.txn === txnId).length,
      1,
    );
    assertEquals(
      deps.requests().filter((request) => request.txn === 'refusal-following'),
      [],
    );
    await addBlock(db, destination, null);
    assert(
      (await adminCall(admin.path, 'federation-outbox/resume', fields))
        .status !== 200,
    );
    await removeBlock(db, destination);
    assertEquals(
      (await adminCall(admin.path, 'federation-outbox/resume', {
        ...fields,
        attempt: attempt + 1,
      })).status,
      500,
    );
    assertEquals(
      (await adminCall(admin.path, 'federation-outbox/resume', fields)).status,
      200,
    );
    assertEquals(
      (await adminCall(admin.path, 'federation-outbox/resume', fields)).status,
      200,
    );
    await deps.restartWorker(1024);
    await home.reconcile();
    assertEquals(
      (await db.query(
        'SELECT state,refused_attempt,resume_attempt FROM commons_jobs',
      ))[0],
      { state: 'refused', refused_attempt: attempt, resume_attempt: attempt },
    );
    const held = await deps.operations(
      'result',
      identity,
      abort.signal,
    ) as Record<string, unknown>;
    assertEquals(held.state, 'refused');
    assertEquals(held.attempt, attempt);
    assertEquals(
      deps.requests().filter((request) => request.txn === txnId).length,
      1,
    );
    await deps.restartWorker(1048576);
    deps.allowDelivery();
    lose = true;
    await home.reconcile();
    assertEquals(
      (await db.query('SELECT resume_attempt FROM commons_jobs'))[0]
        .resume_attempt,
      attempt,
    );
    assertEquals(
      resumeCalls,
      2,
      'one denied capacity request and one actual release',
    );
    abort.abort();
    await pending;
    await home.stop();
    await admin.shutdown();
    adminClosed = true;
    await store.close();
    store = await openStore(settings, { schemas: { server: serverSchema } });
    db = await store.server();
    home = commonsHomeSender({
      db,
      binding: deps.binding,
      signer: {
        ...deps.signer,
        keyId: 'ed25519:changed',
        sign() {
          throw new Error('must reuse original signature');
        },
      },
      operations,
      transactionBytes: 1,
      privateBytes: 8388608,
    });
    await home.ready;
    await eventually(async () => {
      await home.reconcile();
      return (await db.query('SELECT state FROM commons_jobs'))[0].state;
    }, (state) => state === 'answered');
    const answer = await home.dispatch(envelope);
    await db.tx(async (tx) => {
      await home.settlement(tx, envelope, answer);
      await completeBatch(
        tx,
        destination,
        await validateFrozenEnvelope(tx, envelope),
      );
      await recordSuccess(tx, destination);
    });
    await home.reconcile();
    assertEquals(
      (await db.query(
        'SELECT state,refused_attempt,resume_attempt,job FROM commons_jobs',
      ))[0],
      {
        state: 'acknowledged',
        refused_attempt: attempt,
        resume_attempt: null,
        job: frozen,
      },
    );
    assertEquals(resumeCalls, 2);
    assertEquals(
      (await db.query(
        'SELECT attempts_total,failures FROM peer_status WHERE destination=?',
        [destination],
      ))[0],
      { attempts_total: 1, failures: 0 },
    );
    assertEquals(
      await db.query(
        "SELECT status FROM commons_delivery_status WHERE destination='c.test'",
      ),
      [{ status: 'transaction-capacity-mismatch' }],
    );
    const observed = await eventually(
      () => Promise.resolve(deps.requests().map((request) => ({ ...request }))),
      (requests) =>
        requests.some((request) => request.txn === 'refusal-following'),
    );
    const attempts = observed.filter((request) => request.txn === txnId);
    assertEquals(attempts.length, 2);
    assertEquals(new Set(attempts.map((request) => request.exact)).size, 1);
    assert(
      observed.findIndex((request) => request.txn === 'refusal-following') >
        observed.findLastIndex((request) => request.txn === txnId),
    );
    return {
      attempt,
      resumeCalls,
      actualDeliveries: attempts.length,
      signedJobHash: await sha256(frozen),
      acknowledged: true,
      workerLimitDenied: true,
      readOnlyRecoveryWhileBlockedAndBelowBudget: true,
    };
  } finally {
    abort.abort();
    await pending;
    await home.stop();
    if (!adminClosed) await admin.shutdown();
    await store.close();
  }
}
