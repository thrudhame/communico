import { assertEquals, assertRejects } from '@std/assert';
import { openStore } from '#engine/store/index.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { SERVER_V13 } from '#tests/fixtures/server-v13.ts';
import { freezeHistoricalEduBatch } from '#tests/fixtures/historical-frozen-batch.ts';
import { retryDestination } from '#engine/federation/sender.ts';
import {
  completeBatch,
  enqueueCurrentSigning,
  enqueueEdu,
  freezeBatch,
  frozenBatch,
  pendingEdus,
} from '#engine/server/delivery.ts';

Deno.test('current signing waits for queued signing bodies before selecting current keys', async function currentSigningOrdersAfterQueuedBodies() {
  const dir = await Deno.makeTempDir();
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { server: serverSchema } });
  try {
    const db = await store.server();
    const user = '@alice:local.test', destination = 'remote.test';
    const other = { user_id: '@bob:local.test', master_key: 'bob' };
    const older = { user_id: user, master_key: 'older' };
    const queued = { user_id: user, master_key: 'queued' };
    await db.tx(async function queueImmutableAndCurrentSigning(tx) {
      await enqueueEdu(
        tx,
        'before',
        destination,
        'm.signing_key_update',
        older,
      );
      await enqueueCurrentSigning(tx, 'replacement', destination, user);
      await enqueueEdu(
        tx,
        'after',
        destination,
        'm.signing_key_update',
        queued,
      );
      await enqueueEdu(tx, 'other', destination, 'm.signing_key_update', other);
      await enqueueEdu(
        tx,
        'elsewhere',
        'other.test',
        'm.signing_key_update',
        older,
      );
      await tx.execute('INSERT INTO public_signing_keys VALUES(?,?,?)', [
        user,
        2,
        JSON.stringify({ master_key: 'at selection' }),
      ]);
    });
    const first = await pendingEdus(db, destination, 3);
    assertEquals(
      first.map((edu) => edu.content),
      [older, queued, other],
      'the current-state marker must not run ahead of queued signing bodies',
    );
    await db.tx(async function completeImmutableSigning(tx) {
      await completeBatch(tx, destination, {
        txnId: 'older-keys',
        body: 'immutable',
        rows: [],
        sources: ['before', 'after'],
      });
      await tx.execute(
        'UPDATE public_signing_keys SET payload=? WHERE subject=?',
        [
          JSON.stringify({ master_key: 'at send' }),
          user,
        ],
      );
    });
    assertEquals(
      (await pendingEdus(db, destination, 1)).map((edu) => edu.content),
      [{ user_id: user, master_key: 'at send' }],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('E3: server v5 upgrade preserves pending work, frozen envelopes survive reopen, and retired PDUs never expire reliable EDUs', async () => {
  const dir = await Deno.makeTempDir();
  const config = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const previous = {
    version: 5,
    apply: async (db: Parameters<typeof serverSchema.apply>[0]) => {
      await db.exec(SERVER_V13);
      await db.exec(
        'DROP TABLE federation_join_attempts; DROP TABLE remote_signing_keys; DROP TABLE public_signing_keys; DROP TABLE device_recovery_requests; DROP TABLE device_subscriptions; DROP TABLE remote_device_keys; DROP TABLE remote_device_users;',
      );
      await db.exec(
        "DROP TABLE edu_outbox; DROP TABLE federation_batches; DELETE FROM counters WHERE name='reliable-edus'",
      );
    },
  };
  let store = await openStore(config, { schemas: { server: previous } });
  try {
    let server = await store.server();
    await server.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!r:test',1,'remote.test','$e','pending',123)",
    );
    await store.close();
    store = await openStore(config, { schemas: { server: serverSchema } });
    server = await store.server();
    await server.tx((tx) =>
      enqueueEdu(tx, 'tenant:one', 'remote.test', 'm.direct_to_device', {
        message_id: 'one',
      })
    );
    const envelope = {
      txnId: 'frozen-one',
      body: '{"pdus":[],"edus":[{"opaque":"one"}]}',
      rows: [{
        room: '!r:test',
        pos: 1,
        destination: 'remote.test',
        event: '$e',
        seq: 1,
        attempts: 0,
        addedMs: 123,
      }],
      sources: ['tenant:one'],
    };
    assertEquals(await freezeBatch(server, 'remote.test', envelope), true);
    await store.close();
    store = await openStore(config, { schemas: { server: serverSchema } });
    server = await store.server();
    assertEquals(await frozenBatch(server, 'remote.test'), envelope);
    await assertRejects(() =>
      server.tx(async (tx) => {
        await completeBatch(tx, 'remote.test', envelope);
        throw new Error('crash after transport success before delivery commit');
      })
    );
    assertEquals(await frozenBatch(server, 'remote.test'), envelope);
    assertEquals(
      (await server.query('SELECT state FROM edu_outbox'))[0].state,
      'pending',
    );
    await server.execute("UPDATE outbox SET state='failed'");
    assertEquals(await frozenBatch(server, 'remote.test'), null);
    assertEquals(
      (await server.query('SELECT state FROM edu_outbox'))[0].state,
      'pending',
    );
    const retry = { ...envelope, txnId: 'frozen-two', rows: [] };
    assertEquals(await freezeBatch(server, 'remote.test', retry), true);
    await server.tx((tx) => completeBatch(tx, 'remote.test', retry));
    assertEquals(await frozenBatch(server, 'remote.test'), null);
    assertEquals(
      (await server.query('SELECT state FROM edu_outbox'))[0].state,
      'sent',
    );
    assertEquals(
      (await server.query('SELECT state FROM outbox'))[0].state,
      'failed',
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('retained completion cannot consume an operator-refreshed PDU generation', async () => {
  const dir = await Deno.makeTempDir();
  const settings = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(settings, { schemas: { server: serverSchema } });
  try {
    let server = await store.server();
    await server.execute(
      "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES('!r:test',1,'remote.test','$e','pending',123)",
    );
    const envelope = {
      txnId: 'retained-one',
      body: 'exact bytes',
      sources: [],
      rows: [{
        room: '!r:test',
        pos: 1,
        destination: 'remote.test',
        event: '$e',
        seq: 1,
        attempts: 0,
        addedMs: 123,
      }],
    };
    assertEquals(await freezeBatch(server, 'remote.test', envelope), true);
    await retryDestination(server, 'remote.test');
    await store.close();
    store = await openStore(settings, { schemas: { server: serverSchema } });
    server = await store.server();
    assertEquals(await frozenBatch(server, 'remote.test', true), envelope);
    await server.tx((tx) => completeBatch(tx, 'remote.test', envelope));
    assertEquals(
      (await server.query('SELECT state FROM outbox'))[0].state,
      'pending',
    );
    assertEquals(await frozenBatch(server, 'remote.test', true), null);
    const generation = Number(
      (await server.query('SELECT added_ms FROM outbox'))[0].added_ms,
    );
    const refreshed = {
      ...envelope,
      txnId: 'retained-two',
      rows: [{ ...envelope.rows[0], addedMs: generation }],
    };
    assertEquals(await freezeBatch(server, 'remote.test', refreshed), true);
    await server.tx((tx) => completeBatch(tx, 'remote.test', refreshed));
    assertEquals(
      (await server.query('SELECT state FROM outbox'))[0].state,
      'sent',
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('E3 v6 FIFO upgrade retains insertion order and exact frozen ownership across reopen', async () => {
  const dir = await Deno.makeTempDir();
  const config = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const previous = {
    version: 6,
    apply: async (db: Parameters<typeof serverSchema.apply>[0]) => {
      await db.exec(SERVER_V13);
      await db.exec(
        'DROP TABLE federation_join_attempts; DROP TABLE remote_signing_keys; DROP TABLE public_signing_keys; DROP TABLE device_recovery_requests; DROP TABLE device_subscriptions; DROP TABLE remote_device_keys; DROP TABLE remote_device_users;',
      );
      await db.exec(
        "DROP INDEX edu_outbox_fifo; DROP INDEX edu_outbox_completed; ALTER TABLE edu_outbox DROP COLUMN enqueue_pos; DELETE FROM counters WHERE name='reliable-edus'",
      );
    },
  };
  let store = await openStore(config, { schemas: { server: previous } });
  const frozen = {
    txnId: 'old-frozen',
    body: 'exact bytes',
    rows: [],
    sources: ['z-old'],
  };
  try {
    let server = await store.server();
    for (const source of ['z-old', 'a-new']) {
      await server.execute(
        "INSERT INTO edu_outbox VALUES(?,'remote.test','m.test',?,'pending')",
        [source, JSON.stringify({ source })],
      );
    }
    await freezeHistoricalEduBatch(server, 'remote.test', frozen);
    await store.close();
    store = await openStore(config, { schemas: { server: serverSchema } });
    server = await store.server();
    assertEquals(await frozenBatch(server, 'remote.test'), frozen);
    await server.tx(async (tx) => {
      await enqueueEdu(tx, '0-newest', 'remote.test', 'm.test', {
        source: '0-newest',
      });
      await enqueueEdu(tx, 'z-old', 'remote.test', 'm.test', {
        replaced: true,
      });
    });
    assertEquals(
      (await pendingEdus(server, 'remote.test', 100)).map((e) => e.content),
      [
        { source: 'z-old' },
        { source: 'a-new' },
        { source: '0-newest' },
      ],
    );
    await server.tx((tx) => completeBatch(tx, 'remote.test', frozen));
    assertEquals(
      (await pendingEdus(server, 'remote.test', 100)).map((e) => e.source),
      ['a-new', '0-newest'],
    );
    await store.close();
    store = await openStore(config, { schemas: { server: serverSchema } });
    assertEquals(
      (await pendingEdus(await store.server(), 'remote.test', 100)).map((e) =>
        e.source
      ),
      ['a-new', '0-newest'],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
