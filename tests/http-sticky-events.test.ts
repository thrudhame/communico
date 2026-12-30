import { assert, assertEquals } from '@std/assert';
import {
  STICKY_EVENT_FIELD,
  STICKY_KEY_CONTENT_FIELD,
  STICKY_MAX_DURATION_MS,
  STICKY_QUERY_PARAM,
  STICKY_TTL_UNSIGNED_FIELD,
} from '#engine/room/sticky.ts';
import { httpSuite } from '#tests/http-app.ts';

type Json = Record<string, unknown>;
type Reply = { status: number; body: Json };
type User = Awaited<
  ReturnType<ReturnType<typeof httpSuite>['registerTestUser']>
>;

const suite = httpSuite('HTTP sticky events');
const slidingRoute =
  '/_matrix/client/unstable/org.matrix.simplified_msc3575/sync';
const stickyExtension = 'org.matrix.msc4354.sticky_events';

async function call(
  path: string,
  token: string | undefined,
  method = 'GET',
  body?: unknown,
): Promise<Reply> {
  const response = await suite.matrix(
    new Request('http://x' + path, {
      method,
      headers: token === undefined ? {} : { Authorization: 'Bearer ' + token },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() as Json };
}

function expectStatus(reply: Reply, status: number): Json {
  assertEquals(reply.status, status, JSON.stringify(reply.body));
  return reply.body;
}

function roomPath(roomId: string): string {
  return '/_matrix/client/v3/rooms/' + encodeURIComponent(roomId);
}

async function fixture(prefix: string, withBob = false) {
  const alice = await suite.registerTestUser(prefix + '-alice', 'pw');
  const bob = withBob
    ? await suite.registerTestUser(prefix + '-bob', 'pw')
    : null;
  const created = await call(
    '/_matrix/client/v3/createRoom',
    alice.access_token!,
    'POST',
    {
      preset: 'public_chat',
      ...(bob === null ? {} : { invite: [bob.user_id] }),
    },
  );
  const roomId = String(expectStatus(created, 200).room_id);
  if (bob !== null) {
    expectStatus(
      await call(roomPath(roomId) + '/join', bob.access_token!, 'POST', {}),
      200,
    );
  }
  return { alice, bob, roomId };
}

async function put(
  path: string,
  user: User,
  content: Json,
): Promise<Json> {
  return expectStatus(
    await call(path, user.access_token!, 'PUT', content),
    200,
  );
}

async function sendSticky(
  roomId: string,
  user: User,
  txnId: string,
  content: Json,
  durationMs = 300_000,
  type = 'm.room.message',
): Promise<string> {
  const query = new URLSearchParams({
    [STICKY_QUERY_PARAM]: String(durationMs),
  });
  const body = await put(
    roomPath(roomId) + '/send/' + encodeURIComponent(type) + '/' + txnId + '?' +
      query,
    user,
    content,
  );
  return String(body.event_id);
}

async function sendStateSticky(
  roomId: string,
  user: User,
  type: string,
  stateKey: string,
  content: Json,
  durationMs = 300_000,
): Promise<string> {
  const query = new URLSearchParams({
    [STICKY_QUERY_PARAM]: String(durationMs),
  });
  const body = await put(
    roomPath(roomId) + '/state/' + encodeURIComponent(type) + '/' +
      encodeURIComponent(stateKey) + '?' + query,
    user,
    content,
  );
  return String(body.event_id);
}

async function syncV3(token: string, timelineLimit?: number): Promise<Json> {
  const query = new URLSearchParams({ timeout: '0' });
  if (timelineLimit !== undefined) {
    query.set(
      'filter',
      JSON.stringify({ room: { timeline: { limit: timelineLimit } } }),
    );
  }
  const reply = await call('/_matrix/client/v3/sync?' + query, token);
  return expectStatus(reply, 200);
}

async function slidingSync(
  token: string,
  body: Json,
  pos?: unknown,
): Promise<Reply> {
  const query = new URLSearchParams({ timeout: '0' });
  if (pos !== undefined) query.set('pos', String(pos));
  return await call(slidingRoute + '?' + query, token, 'POST', body);
}

function joinedRoom(body: Json, roomId: string): Json {
  const rooms = (body.rooms as Json).join as Json;
  return rooms[roomId] as Json;
}

function eventIds(events: unknown): string[] {
  return (events as Json[]).map((event) => String(event.event_id));
}

function timelineIds(room: Json): string[] {
  return eventIds((room.timeline as Json).events);
}

function stickyIds(room: Json): string[] {
  const sticky = room[STICKY_EVENT_FIELD] as Json | undefined;
  return sticky === undefined ? [] : eventIds(sticky.events);
}

function slidingSticky(reply: Reply): Json {
  return (reply.body.extensions as Json)[stickyExtension] as Json;
}

function slidingStickyIds(reply: Reply, roomId: string): string[] {
  const extension = slidingSticky(reply);
  const room = (extension.rooms as Json)[roomId] as Json | undefined;
  return room === undefined ? [] : eventIds(room.events);
}

function slidingRequest(
  roomLimit: number,
  since?: string,
  stickyLimit = 100,
): Json {
  return {
    conn_id: 'sticky-events',
    lists: {
      main: {
        ranges: [[0, 19]],
        required_state: [],
        timeline_limit: roomLimit,
      },
    },
    extensions: {
      [stickyExtension]: {
        enabled: true,
        limit: stickyLimit,
        ...(since === undefined ? {} : { since }),
      },
    },
  };
}

function assertStickyShape(event: Json, durationMs: number): void {
  assertEquals(event[STICKY_EVENT_FIELD], { duration_ms: durationMs });
  const unsigned = event.unsigned as Json;
  const ttl = unsigned[STICKY_TTL_UNSIGNED_FIELD];
  assert(typeof ttl === 'number' && Number.isSafeInteger(ttl));
  assert(ttl > 0 && ttl <= durationMs);
}

suite.test('discovery, validation, and sticky message/state serialization', async () => {
  const f = await fixture('sticky-discovery');
  const versions = await call('/_matrix/client/versions', undefined);
  assertEquals(
    (expectStatus(versions, 200).unstable_features as Json)[
      'org.matrix.msc4354'
    ],
    true,
  );

  const invalid = [
    '0',
    '-1',
    '1.5',
    String(STICKY_MAX_DURATION_MS + 1),
    'nope',
  ];
  for (const [index, value] of invalid.entries()) {
    const query = new URLSearchParams({ [STICKY_QUERY_PARAM]: value });
    const reply = await call(
      roomPath(f.roomId) + '/send/m.room.message/invalid-' + index + '?' +
        query,
      f.alice.access_token!,
      'PUT',
      { msgtype: 'm.text', body: 'invalid' },
    );
    assertEquals(reply.status, 400, JSON.stringify(reply.body));
    assertEquals(reply.body.errcode, 'M_INVALID_PARAM');
  }
  const stateQuery = new URLSearchParams({
    [STICKY_QUERY_PARAM]: String(STICKY_MAX_DURATION_MS + 1),
  });
  const badState = await call(
    roomPath(f.roomId) + '/state/org.example.sticky/key?' + stateQuery,
    f.alice.access_token!,
    'PUT',
    { value: true },
  );
  assertEquals(badState.status, 400);
  assertEquals(badState.body.errcode, 'M_INVALID_PARAM');

  const duration = 120_000;
  const messageId = await sendSticky(
    f.roomId,
    f.alice,
    'sticky-message',
    { msgtype: 'm.text', body: 'sticky message' },
    duration,
  );
  const stateId = await sendStateSticky(
    f.roomId,
    f.alice,
    'org.example.sticky_state',
    'call',
    { value: 1, [STICKY_KEY_CONTENT_FIELD]: 'call-key' },
    duration,
  );
  for (const eventId of [messageId, stateId]) {
    const event = expectStatus(
      await call(
        roomPath(f.roomId) + '/event/' + encodeURIComponent(eventId),
        f.alice.access_token!,
      ),
      200,
    );
    assertStickyShape(event, duration);
  }
});

suite.test('sticky key replacement supersedes only the same sender, type, and key', async () => {
  const f = await fixture('sticky-replacement', true);
  const oldId = await sendSticky(
    f.roomId,
    f.alice,
    'replace-old',
    { body: 'old', [STICKY_KEY_CONTENT_FIELD]: 'shared' },
    300_000,
    'org.example.call',
  );
  const bobId = await sendSticky(
    f.roomId,
    f.bob!,
    'replace-bob',
    { body: 'bob', [STICKY_KEY_CONTENT_FIELD]: 'shared' },
    300_000,
    'org.example.call',
  );
  const otherId = await sendSticky(
    f.roomId,
    f.alice,
    'replace-other',
    { body: 'other', [STICKY_KEY_CONTENT_FIELD]: 'other' },
    300_000,
    'org.example.call',
  );
  const newId = await sendSticky(
    f.roomId,
    f.alice,
    'replace-new',
    { body: 'new', [STICKY_KEY_CONTENT_FIELD]: 'shared' },
    300_000,
    'org.example.call',
  );

  const joined = joinedRoom(await syncV3(f.alice.access_token!, 0), f.roomId);
  assertEquals(stickyIds(joined), [bobId, otherId, newId]);
  assert(!stickyIds(joined).includes(oldId));
});

suite.test('Sync v3 deduplicates sticky events after applying the timeline limit', async () => {
  const f = await fixture('sticky-sync-window');
  const stickyId = await sendSticky(
    f.roomId,
    f.alice,
    'sync-sticky',
    { msgtype: 'm.text', body: 'sticky' },
  );
  const regularId = await put(
    roomPath(f.roomId) + '/send/m.room.message/sync-regular',
    f.alice,
    { msgtype: 'm.text', body: 'regular' },
  );

  const limited = joinedRoom(await syncV3(f.alice.access_token!, 1), f.roomId);
  assertEquals(timelineIds(limited), [String(regularId.event_id)]);
  assertEquals(stickyIds(limited), [stickyId]);
  const stickyEvent =
    ((limited[STICKY_EVENT_FIELD] as Json).events as Json[])[0];
  assertStickyShape(stickyEvent, 300_000);

  const complete = joinedRoom(
    await syncV3(f.alice.access_token!, 100),
    f.roomId,
  );
  assert(timelineIds(complete).includes(stickyId));
  assertEquals(complete[STICKY_EVENT_FIELD], undefined);
});

suite.test('Sliding Sync sticky extension paginates and deduplicates room timelines', async () => {
  const f = await fixture('sticky-sliding');
  const firstId = await sendSticky(
    f.roomId,
    f.alice,
    'sliding-first',
    { msgtype: 'm.text', body: 'first' },
  );
  const secondId = await sendSticky(
    f.roomId,
    f.alice,
    'sliding-second',
    { msgtype: 'm.text', body: 'second' },
  );
  const regularId = await put(
    roomPath(f.roomId) + '/send/m.room.message/sliding-regular',
    f.alice,
    { msgtype: 'm.text', body: 'regular' },
  );

  const first = await slidingSync(f.alice.access_token!, slidingRequest(2));
  expectStatus(first, 200);
  const room = (first.body.rooms as Json)[f.roomId] as Json;
  assertEquals(eventIds(room.timeline), [secondId, String(regularId.event_id)]);
  assertEquals(slidingStickyIds(first, f.roomId), [firstId]);
  const nextBatch = String(slidingSticky(first).next_batch);
  assert(/^sticky_[1-9]\d*$/.test(nextBatch));
  const stickyEvent = ((slidingSticky(first).rooms as Json)[f.roomId] as Json)
    .events as Json[];
  assertStickyShape(stickyEvent[0], 300_000);

  const quiet = await slidingSync(
    f.alice.access_token!,
    slidingRequest(2, nextBatch),
    first.body.pos,
  );
  expectStatus(quiet, 200);
  assertEquals(slidingStickyIds(quiet, f.roomId), []);
  assertEquals(slidingSticky(quiet).next_batch, nextBatch);

  const thirdId = await sendSticky(
    f.roomId,
    f.alice,
    'sliding-third',
    { msgtype: 'm.text', body: 'third' },
  );
  const third = await slidingSync(
    f.alice.access_token!,
    slidingRequest(0, nextBatch),
    quiet.body.pos,
  );
  expectStatus(third, 200);
  assertEquals(slidingStickyIds(third, f.roomId), [thirdId]);
  const advanced = String(slidingSticky(third).next_batch);
  assert(/^sticky_[1-9]\d*$/.test(advanced));
  assert(
    Number(advanced.slice('sticky_'.length)) >
      Number(nextBatch.slice('sticky_'.length)),
  );
});

suite.test('Sliding Sync delivers a same-key replacement for the sole sticky event', async () => {
  const f = await fixture('sticky-replacement-cursor');
  const originalId = await sendSticky(
    f.roomId,
    f.alice,
    'replace-cursor-old',
    { msgtype: 'm.text', body: 'old', [STICKY_KEY_CONTENT_FIELD]: 'shared' },
  );
  const initial = await slidingSync(f.alice.access_token!, slidingRequest(0));
  expectStatus(initial, 200);
  assertEquals(slidingStickyIds(initial, f.roomId), [originalId]);
  const since = String(slidingSticky(initial).next_batch);

  const replacementId = await sendSticky(
    f.roomId,
    f.alice,
    'replace-cursor-new',
    { msgtype: 'm.text', body: 'new', [STICKY_KEY_CONTENT_FIELD]: 'shared' },
  );
  const incremental = await slidingSync(
    f.alice.access_token!,
    slidingRequest(0, since),
    initial.body.pos,
  );
  expectStatus(incremental, 200);
  assertEquals(slidingStickyIds(incremental, f.roomId), [replacementId]);
});

suite.test('Sliding Sync keeps independent sticky cursors for two rooms', async () => {
  const f = await fixture('sticky-room-cuts');
  const created = await call(
    '/_matrix/client/v3/createRoom',
    f.alice.access_token!,
    'POST',
    { preset: 'public_chat' },
  );
  const [roomA, roomB] = [
    f.roomId,
    String(expectStatus(created, 200).room_id),
  ].sort();
  const nextBId = await sendSticky(
    roomB,
    f.alice,
    'room-cuts-b',
    { msgtype: 'm.text', body: 'B next' },
  );
  const firstAId = await sendSticky(
    roomA,
    f.alice,
    'room-cuts-a-first',
    { msgtype: 'm.text', body: 'A first' },
  );
  const secondAId = await sendSticky(
    roomA,
    f.alice,
    'room-cuts-a-second',
    { msgtype: 'm.text', body: 'A second' },
  );

  const initial = await slidingSync(
    f.alice.access_token!,
    slidingRequest(0, undefined, 2),
  );
  expectStatus(initial, 200);
  assertEquals(slidingStickyIds(initial, roomA), [firstAId, secondAId]);
  assertEquals(slidingStickyIds(initial, roomB), []);

  const incremental = await slidingSync(
    f.alice.access_token!,
    slidingRequest(0, String(slidingSticky(initial).next_batch), 2),
    initial.body.pos,
  );
  expectStatus(incremental, 200);
  assertEquals(slidingStickyIds(incremental, roomB), [nextBId]);
});

suite.test('redacting a sticky event removes it from sticky sync delivery', async () => {
  const f = await fixture('sticky-redaction');
  const stickyId = await sendSticky(
    f.roomId,
    f.alice,
    'redact-sticky',
    { msgtype: 'm.text', body: 'redact me' },
  );
  await put(
    roomPath(f.roomId) + '/send/m.room.message/redact-regular',
    f.alice,
    { msgtype: 'm.text', body: 'latest' },
  );
  assertEquals(
    stickyIds(joinedRoom(await syncV3(f.alice.access_token!, 1), f.roomId)),
    [stickyId],
  );
  const before = await slidingSync(f.alice.access_token!, slidingRequest(0));
  expectStatus(before, 200);
  assertEquals(slidingStickyIds(before, f.roomId), [stickyId]);
  const nextBatch = String(slidingSticky(before).next_batch);
  assert(/^sticky_[1-9]\d*$/.test(nextBatch));
  await put(
    roomPath(f.roomId) + '/redact/' + encodeURIComponent(stickyId) +
      '/redact-sticky-txn',
    f.alice,
    { reason: 'done' },
  );
  const after = joinedRoom(await syncV3(f.alice.access_token!, 1), f.roomId);
  assertEquals(after[STICKY_EVENT_FIELD], undefined);

  const nextId = await sendSticky(
    f.roomId,
    f.alice,
    'redact-next-sticky',
    { msgtype: 'm.text', body: 'next sticky' },
  );
  const next = await slidingSync(
    f.alice.access_token!,
    slidingRequest(0, nextBatch),
    before.body.pos,
  );
  expectStatus(next, 200);
  assertEquals(slidingStickyIds(next, f.roomId), [nextId]);
});

suite.test('expired sticky events are excluded and no longer carry a TTL', async () => {
  const f = await fixture('sticky-expiry');
  const clock = Date.now;
  let now = clock();
  Date.now = () => now;
  try {
    const stickyId = await sendSticky(
      f.roomId,
      f.alice,
      'expiring-sticky',
      { msgtype: 'm.text', body: 'expires' },
      1_000,
    );
    now += 1_001;
    const synced = joinedRoom(await syncV3(f.alice.access_token!, 0), f.roomId);
    assertEquals(synced[STICKY_EVENT_FIELD], undefined);

    const sliding = await slidingSync(f.alice.access_token!, slidingRequest(0));
    expectStatus(sliding, 200);
    assertEquals(slidingStickyIds(sliding, f.roomId), []);

    const event = expectStatus(
      await call(
        roomPath(f.roomId) + '/event/' + encodeURIComponent(stickyId),
        f.alice.access_token!,
      ),
      200,
    );
    assertEquals(event[STICKY_EVENT_FIELD], { duration_ms: 1_000 });
    assertEquals(
      (event.unsigned as Json)[STICKY_TTL_UNSIGNED_FIELD],
      undefined,
    );
  } finally {
    Date.now = clock;
  }
});
