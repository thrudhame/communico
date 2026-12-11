import { assertEquals, assertRejects } from '@std/assert';
import { theApp } from '#engine/app.ts';
import { clientCompletion } from '#engine/client/completion.ts';
import { parseStreamToken } from '#engine/client/tokens.ts';
import { createRoom } from '#engine/room/create.ts';
import { onEphemeral, setPresence } from '#engine/server/ephemeral.ts';
import { Conn } from '#engine/store/db.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { httpSuite } from '#tests/http-app.ts';

const suite = httpSuite('HTTP classic sync storage pressure');

function refuseWrites(
  prefixes: string[],
  failure: Error = new StoragePressureError(),
) {
  const original = Conn.prototype.execute;
  const attempts: string[] = [];
  Conn.prototype.execute = function (sql, values) {
    const match = prefixes.find((prefix) => sql.startsWith(prefix));
    if (match) {
      attempts.push(match);
      throw failure;
    }
    return original.call(this, sql, values);
  };
  return { attempts, restore: () => Conn.prototype.execute = original };
}

async function request(
  token: string,
  path: string,
  body?: object,
  status = 200,
) {
  const response = await suite.matrix(
    new Request(
      'http://x/_matrix/client/v3/' + path,
      {
        headers: { Authorization: 'Bearer ' + token },
        ...(body === undefined ? {} : {
          method: 'PUT',
          body: JSON.stringify(body),
        }),
      },
    ),
  );
  assertEquals(response.status, status, await response.clone().text());
  return await response.json();
}

function sync(token: string, since?: string, timeout = 0) {
  return request(
    token,
    `sync?timeout=${timeout}&set_presence=offline` +
      (since === undefined ? '' : '&since=' + encodeURIComponent(since)),
  );
}

suite.test('a refused proof returns the durable ACK cut even for an empty page', async () => {
  const a = await suite.registerTestUser('pressure-inbox', 'pw');
  const b = await suite.registerTestUser('pressure-empty', 'pw');
  await request(a.access_token!, 'sendToDevice/m.test/one', {
    messages: { [a.user_id]: { [a.device_id!]: { n: 1 } } },
  });
  const proof = 'INSERT INTO sync_deliveries';
  const refusal = refuseWrites([proof]);
  let deferred;
  try {
    deferred = await sync(a.access_token!);
    const empty = await sync(b.access_token!);
    for (const response of [deferred, empty]) {
      assertEquals(response.to_device, { events: [] });
      assertEquals(parseStreamToken(response.next_batch)?.mSeq, 0);
    }
    assertEquals(refusal.attempts, [proof, proof]);
  } finally {
    refusal.restore();
  }
  const delivered = await sync(a.access_token!, deferred.next_batch);
  assertEquals(
    delivered.to_device.events.map((e: { content: object }) => e.content),
    [{ n: 1 }],
  );
  assertEquals(parseStreamToken(delivered.next_batch)?.mSeq, 1);

  // Refuse the deletion after the ACK upsert, not just the first write.
  const deletion = 'DELETE FROM to_device_inbox';
  const ack = refuseWrites([deletion, proof]);
  try {
    const rolledBack = await sync(a.access_token!, delivered.next_batch);
    assertEquals(rolledBack.to_device, { events: [] });
    assertEquals(parseStreamToken(rolledBack.next_batch)?.mSeq, 0);
    assertEquals(ack.attempts, [deletion, proof]);
  } finally {
    ack.restore();
  }
  const recovered = await sync(a.access_token!, delivered.next_batch);
  assertEquals(recovered.to_device, { events: [] });
  assertEquals(parseStreamToken(recovered.next_batch)?.mSeq, 1);
  assertEquals((await sync(a.access_token!, recovered.next_batch)).to_device, {
    events: [],
  });
});

suite.test('classic sync leaves a refused retirement for the next sync', async () => {
  const app = theApp();
  const a = await suite.registerTestUser('pressure-retirement', 'pw');
  const device = await deviceIdentity(
    app.tenant,
    'pressure-retirement',
    a.device_id!,
  );
  const { roomId } = await createRoom(
    app.store,
    { creator: a.user_id },
    app.tenant.signer(),
  );
  const sent = await request(
    a.access_token!,
    `rooms/${encodeURIComponent(roomId)}/send/m.room.message/pending`,
    { msgtype: 'm.text', body: 'published before retirement' },
  );
  const pending = () => app.tenant.tx((tx) => tx.completion.pending(device));
  const captured = await pending();
  assertEquals(captured.length, 1);
  const deletion = 'DELETE FROM client_completion_cuts';
  const refusal = refuseWrites([deletion]);
  let response;
  try {
    response = await sync(a.access_token!);
    assertEquals(
      response.rooms.join[roomId].timeline.events.at(-1).event_id,
      sent.event_id,
    );
    assertEquals(await pending(), captured);
    assertEquals(refusal.attempts, [deletion]);
    const strict = await clientCompletion(app, device);
    await assertRejects(strict.retire, StoragePressureError);
  } finally {
    refusal.restore();
  }
  const unexpected = refuseWrites(
    [deletion],
    new Error('unexpected retirement failure'),
  );
  try {
    const consumer = await clientCompletion(
      app,
      device,
      undefined,
      'retry-retirement',
    );
    await assertRejects(
      consumer.retire,
      Error,
      'unexpected retirement failure',
    );
    assertEquals(await pending(), captured);
  } finally {
    unexpected.restore();
  }
  await sync(a.access_token!, response.next_batch);
  assertEquals(await pending(), []);
});

suite.test('long polling and rendering use committed presence and leave expiry for recovery', async () => {
  const app = theApp();
  const a = await suite.registerTestUser('pressure-presence', 'pw');
  const baseline = await sync(a.access_token!);
  const clock = Date.now;
  const held = clock();
  const notices: string[] = [];
  const stop = onEphemeral((server, change) => {
    if (server === app.server && change.kind === 'presence') {
      notices.push(change.row.presence);
    }
  });
  try {
    Date.now = () => held;
    await setPresence(app.server, a.user_id, 'online', 'committed', {
      remote: true,
    });
    Date.now = () => held + 31 * 60 * 1000;
    const observe = 'INSERT INTO presence_observations';
    const project = 'UPDATE presence SET presence=';
    const finish = 'UPDATE presence_observations SET last_sync_ms=';
    const refusal = refuseWrites([observe, project, finish]);
    let deferred;
    try {
      deferred = await sync(a.access_token!, baseline.next_batch, 1000);
      assertEquals(refusal.attempts, [observe, project, project, finish]);
      assertEquals(deferred.presence.events[0].content.presence, 'online');
      assertEquals(deferred.presence.events[0].content.status_msg, 'committed');
      assertEquals(
        parseStreamToken(deferred.next_batch)?.pSeq,
        parseStreamToken(baseline.next_batch)!.pSeq + 1,
      );
      assertEquals(notices, ['online']);
    } finally {
      refusal.restore();
    }
    const recovered = await sync(a.access_token!, deferred.next_batch);
    assertEquals(recovered.presence.events[0].content.presence, 'offline');
    assertEquals(
      parseStreamToken(recovered.next_batch)?.pSeq,
      parseStreamToken(deferred.next_batch)!.pSeq + 1,
    );
    assertEquals(notices, ['online', 'offline']);
  } finally {
    Date.now = clock;
    stop();
  }
});
