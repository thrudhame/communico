import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { setConfigForTests } from '#engine/config.ts';
import { theApp } from '#engine/app.ts';
import { httpSuite } from '#tests/http-app.ts';
import {
  STICKY_EVENT_FIELD,
  STICKY_KEY_CONTENT_FIELD,
  STICKY_QUERY_PARAM,
  STICKY_TTL_UNSIGNED_FIELD,
} from '#engine/room/sticky.ts';

const suite = httpSuite('HTTP delayed events and state-after dialect');
const management = '/_matrix/client/unstable/org.matrix.msc4140/delayed_events';
const slidingRoute =
  '/_matrix/client/unstable/org.matrix.simplified_msc3575/sync';
const stickyExtension = 'org.matrix.msc4354.sticky_events';
type Json = Record<string, unknown>;
type WireEvent = {
  event_id: string;
  content: Json;
  unsigned?: Json;
  [STICKY_EVENT_FIELD]?: { duration_ms: number };
};
async function call(
  path: string,
  token?: string,
  method = 'GET',
  body?: unknown,
) {
  const result = await suite.matrix(
    new Request('http://x' + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: result.status, body: await result.json() };
}
async function fixture(name: string) {
  const a = await suite.registerTestUser(name, 'pw');
  const token = a.access_token!;
  const r = await call('/_matrix/client/v3/createRoom', token, 'POST', {});
  assertEquals(r.status, 200);
  return { user: a.user_id, token, room: r.body.room_id as string };
}
function syncStickyEvents(body: Json, roomId: string): WireEvent[] {
  const rooms = body.rooms as Json;
  const joined = (rooms.join as Json)[roomId] as Json;
  const sticky = joined[STICKY_EVENT_FIELD] as Json | undefined;
  return sticky === undefined ? [] : sticky.events as WireEvent[];
}
function slidingStickyEvents(body: Json, roomId: string): WireEvent[] {
  const extensions = body.extensions as Json;
  const extension = extensions[stickyExtension] as Json;
  const room = (extension.rooms as Json)[roomId] as Json | undefined;
  return room === undefined ? [] : room.events as WireEvent[];
}
function slidingStickyBatch(body: Json): string {
  const extensions = body.extensions as Json;
  const extension = extensions[stickyExtension] as Json;
  return String(extension.next_batch);
}
function assertStickyShape(event: WireEvent, durationMs: number): void {
  assertEquals(event[STICKY_EVENT_FIELD], { duration_ms: durationMs });
  const ttl = event.unsigned?.[STICKY_TTL_UNSIGNED_FIELD];
  assert(typeof ttl === 'number' && Number.isSafeInteger(ttl));
  assert(ttl > 0 && ttl <= durationMs);
}
async function syncV3Sticky(token: string, roomId: string) {
  const query = new URLSearchParams({
    timeout: '0',
    filter: JSON.stringify({ room: { timeline: { limit: 0 } } }),
  });
  const reply = await call('/_matrix/client/v3/sync?' + query, token);
  assertEquals(reply.status, 200, JSON.stringify(reply.body));
  return syncStickyEvents(reply.body, roomId);
}
async function slidingStickySync(
  token: string,
  options: { pos?: unknown; since?: string } = {},
) {
  const query = new URLSearchParams({ timeout: '0' });
  if (options.pos !== undefined) query.set('pos', String(options.pos));
  return await call(slidingRoute + '?' + query, token, 'POST', {
    conn_id: 'delayed-sticky',
    lists: {
      main: {
        ranges: [[0, 19]],
        required_state: [],
        timeline_limit: 0,
      },
    },
    extensions: {
      [stickyExtension]: {
        enabled: true,
        ...(options.since === undefined ? {} : { since: options.since }),
      },
    },
  });
}
suite.test('off defaults, truthful capabilities and no immediate-success fallthrough', async () => {
  const a = await fixture('delay-off');
  const path = '/_matrix/client/v3/rooms/' + encodeURIComponent(a.room) +
    '/state/test/own';
  assertEquals(
    (await call(path + '?org.matrix.msc4140.delay=100', a.token, 'PUT', {}))
      .status,
    403,
  );
  assertEquals((await call(path, a.token)).status, 404);
  assertEquals((await call(management)).status, 401);
  assertEquals(
    (await call('/_matrix/client/versions')).body
      .unstable_features['org.matrix.msc4140'],
    false,
  );
  assertEquals(
    (await call('/_matrix/client/v3/capabilities', a.token)).body
      .capabilities['org.matrix.msc4140.delayed_events'],
    { max_delay_ms: 0, max_scheduled: 100 },
  );
});
suite.test('state routes, owned reads, bearer management, restart, cancel, send and limits', async () => {
  setConfigForTests({ delayedevents: { maxdelayms: 60000, maxperuser: 2 } });
  try {
    const a = await fixture('delay-on');
    const b = await fixture('delay-other');
    const base = '/_matrix/client/v3/rooms/' + encodeURIComponent(a.room) +
      '/state/test';
    assertEquals(
      (await call('/_matrix/client/versions')).body
        .unstable_features['org.matrix.msc4140'],
      true,
    );
    for (const raw of ['-1', '1.2', 'NaN', '9007199254740992']) {
      assertEquals(
        (await call(
          base + '?org.matrix.msc4140.delay=' + raw,
          a.token,
          'PUT',
          {},
        )).status,
        400,
      );
    }
    assertEquals(
      (await call(base + '?org.matrix.msc4140.delay=60001', a.token, 'PUT', {}))
        .body.errcode,
      'M_DELAY_TOO_LARGE',
    );
    const first = await call(
      base + '?org.matrix.msc4140.delay=60000',
      a.token,
      'PUT',
      { value: 1 },
    );
    assertEquals(first.status, 200);
    assert(first.body.delay_id);
    assertEquals(first.body.event_id, undefined);
    const id = first.body.delay_id;
    assertEquals((await call(base, a.token)).status, 404);
    assertEquals((await call(management + '/' + id, b.token)).status, 404);
    const own = await call(management + '/' + id, a.token);
    assertEquals(own.body.content, { value: 1 });
    assertEquals(own.body.state_key, '');
    assertEquals(own.body.delay_ms, 60000);
    assertEquals(
      (await call(management + '/' + id, undefined, 'POST', {
        action: 'restart',
      })).status,
      200,
    );
    assertEquals(
      (await call(management + '/' + id + '/nonsense', undefined, 'POST', {}))
        .status,
      400,
    );
    assertEquals(
      (await call(management + '/' + id, undefined, 'POST', {})).body.errcode,
      'M_MISSING_PARAM',
    );
    const second = await call(
      base + '/key?org.matrix.msc4140.delay=60000',
      a.token,
      'PUT',
      { value: 2 },
    );
    assertNotEquals(id, second.body.delay_id);
    assertEquals(
      (await call(
        base + '/third?org.matrix.msc4140.delay=60000',
        a.token,
        'PUT',
        {},
      )).status,
      429,
    );
    const listed = await call(management, a.token);
    assertEquals(listed.body.delayed_events.length, 2);
    assertEquals(listed.body.delayed_events[0].delay, 60000);
    assertEquals(
      (await call(management + '/' + id + '/send', undefined, 'POST', {}))
        .status,
      200,
    );
    assertEquals((await call(base, a.token)).body, { value: 1 });
    assertEquals(
      (await call(management + '/' + id + '/restart', undefined, 'POST', {}))
        .status,
      404,
    );
    assertEquals(
      (await call(management + '/' + second.body.delay_id, undefined, 'POST', {
        action: 'cancel',
      })).status,
      200,
    );
    assertEquals((await call(base + '/key', a.token)).status, 404);
    assertEquals((await call(management, a.token)).body, {
      delayed_events: [],
    });
  } finally {
    setConfigForTests({});
  }
});
suite.test('invalid delayed sticky durations are rejected before scheduling', async () => {
  setConfigForTests({ delayedevents: { maxdelayms: 60000 } });
  try {
    const a = await fixture('delay-sticky-invalid');
    const path = '/_matrix/client/v3/rooms/' + encodeURIComponent(a.room) +
      '/state/org.example.call.member/call';
    for (const duration of ['0', '3600001']) {
      const query = new URLSearchParams({
        'org.matrix.msc4140.delay': '60000',
        [STICKY_QUERY_PARAM]: duration,
      });
      const reply = await call(path + '?' + query, a.token, 'PUT', {
        membership: 'leave',
        [STICKY_KEY_CONTENT_FIELD]: 'shared-call',
      });
      assertEquals(reply.status, 400, JSON.stringify(reply.body));
      assertEquals(reply.body.errcode, 'M_INVALID_PARAM');
      assertEquals((await call(management, a.token)).body, {
        delayed_events: [],
      });
    }
  } finally {
    setConfigForTests({});
  }
});

for (const fire of ['send', 'timeout'] as const) {
  suite.test(`delayed sticky leave is retained beside earlier same-key events on ${fire}`, async () => {
    setConfigForTests({ delayedevents: { maxdelayms: 60000 } });
    const clock = Date.now;
    let now = clock();
    if (fire === 'timeout') Date.now = () => now;
    try {
      const name = 'delay-sticky-' + fire;
      const a = await fixture(name);
      const path = '/_matrix/client/v3/rooms/' + encodeURIComponent(a.room) +
        '/state/org.example.call.member/call';
      const activeDuration = 300000;
      const leaveDuration = 120000;
      const activeContent = {
        membership: 'join',
        [STICKY_KEY_CONTENT_FIELD]: 'shared-call',
      };
      const activeQuery = new URLSearchParams({
        [STICKY_QUERY_PARAM]: String(activeDuration),
      });
      const active = await call(
        path + '?' + activeQuery,
        a.token,
        'PUT',
        activeContent,
      );
      assertEquals(active.status, 200, JSON.stringify(active.body));
      const activeId = String(active.body.event_id);
      const initial = await slidingStickySync(a.token);
      assertEquals(initial.status, 200, JSON.stringify(initial.body));
      assertEquals(
        slidingStickyEvents(initial.body, a.room).map((event) =>
          event.event_id
        ),
        [activeId],
      );
      const since = slidingStickyBatch(initial.body);

      const leaveContent = {
        membership: 'leave',
        [STICKY_KEY_CONTENT_FIELD]: 'shared-call',
      };
      const delayedQuery = new URLSearchParams({
        'org.matrix.msc4140.delay': '60000',
        [STICKY_QUERY_PARAM]: String(leaveDuration),
      });
      const scheduled = await call(
        path + '?' + delayedQuery,
        a.token,
        'PUT',
        leaveContent,
      );
      assertEquals(scheduled.status, 200, JSON.stringify(scheduled.body));
      const delayId = String(scheduled.body.delay_id);
      const stored = await theApp().tenant.tx((tx) =>
        tx.delayedEvents.get(delayId)
      );
      assertEquals(stored?.stickyDurationMs, leaveDuration);
      const listed = await call(management + '/' + delayId, a.token);
      assertEquals(listed.status, 200, JSON.stringify(listed.body));
      assertEquals(listed.body.delay_ms, 60000);
      assertEquals(listed.body.content, leaveContent);

      if (fire === 'send') {
        const sent = await call(
          management + '/' + delayId + '/send',
          a.token,
          'POST',
          {},
        );
        assertEquals(sent.status, 200, JSON.stringify(sent.body));
      } else {
        now += 60001;
        await theApp().delayedEvents.drain();
      }

      const synced = await syncV3Sticky(a.token, a.room);
      assertEquals(synced.length, 2);
      const activeEvent = synced[0];
      const leave = synced[1];
      assertEquals(activeEvent.event_id, activeId);
      assertEquals(activeEvent.content, activeContent);
      assertStickyShape(activeEvent, activeDuration);
      assertNotEquals(leave.event_id, activeId);
      assertEquals(leave.content, leaveContent);
      assertStickyShape(leave, leaveDuration);

      const incremental = await slidingStickySync(a.token, {
        pos: initial.body.pos,
        since,
      });
      assertEquals(incremental.status, 200, JSON.stringify(incremental.body));
      const replacement = slidingStickyEvents(incremental.body, a.room);
      assertEquals(replacement.map((event) => event.event_id), [
        leave.event_id,
      ]);
      assertStickyShape(replacement[0], leaveDuration);
    } finally {
      Date.now = clock;
      setConfigForTests({});
    }
  });
}
suite.test('message transaction retries schedule once and expiry reaches timeline', async () => {
  setConfigForTests({ delayedevents: { maxdelayms: 60000 } });
  try {
    const a = await fixture('delay-message');
    const room = encodeURIComponent(a.room);
    const path = '/_matrix/client/v3/rooms/' + room +
      '/send/m.room.encrypted/txn?org.matrix.msc4140.delay=60000';
    const first = await call(path, a.token, 'PUT', {
      algorithm: 'test',
      ciphertext: 'opaque',
    });
    assertEquals(first.status, 200);
    assertEquals(
      (await call(path, a.token, 'PUT', { different: true })).body,
      first.body,
    );
    assertEquals(
      (await call(management, a.token)).body.delayed_events.length,
      1,
    );
    assertEquals(
      (await call(
        management + '/' + first.body.delay_id + '/send',
        a.token,
        'POST',
        {},
      )).status,
      200,
    );
    const sync = await call('/_matrix/client/v3/sync', a.token);
    assert(
      sync.body.rooms.join[a.room].timeline.events.some((
        e: { content: unknown },
      ) =>
        JSON.stringify(e.content) ===
          JSON.stringify({ algorithm: 'test', ciphertext: 'opaque' })
      ),
    );
    assertEquals((await call(path, a.token, 'PUT', {})).body, first.body);
    assertEquals(
      (await call(management, a.token)).body.delayed_events.length,
      0,
    );
  } finally {
    setConfigForTests({});
  }
});
suite.test('zero delay is a scheduled command and completes without manual send', async () => {
  setConfigForTests({ delayedevents: { maxdelayms: 60000 } });
  try {
    const a = await fixture('delay-zero');
    const path = '/_matrix/client/v3/rooms/' + encodeURIComponent(a.room) +
      '/state/test/zero';
    const first = await call(
      path + '?org.matrix.msc4140.delay=0',
      a.token,
      'PUT',
      { sent: true },
    );
    assertEquals(first.status, 200);
    assert(first.body.delay_id);
    await theApp().delayedEvents.drain();
    const end = Date.now() + 5000;
    let result = await call(path, a.token);
    while (result.status !== 200 && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 20));
      result = await call(path, a.token);
    }
    assertEquals(result.body, { sent: true });
  } finally {
    setConfigForTests({});
  }
});
suite.test('stable/unstable state-after use one captured cut and matching wire names', async () => {
  const a = await fixture('delay-dialect');
  const path = '/_matrix/client/v3/sync?set_presence=offline&';
  for (
    const [query, key] of [['use_state_after=true', 'state_after'], [
      'org.matrix.msc4222.use_state_after=true',
      'org.matrix.msc4222.state_after',
    ], [
      'use_state_after=true&org.matrix.msc4222.use_state_after=true',
      'state_after',
    ]]
  ) {
    const result = await call(path + query, a.token);
    assertEquals(result.status, 200);
    const room = result.body.rooms.join[a.room];
    assert(room[key]);
    assertEquals(room.state, undefined);
    assertEquals(
      room[
        key === 'state_after' ? 'org.matrix.msc4222.state_after' : 'state_after'
      ],
      undefined,
    );
  }
  const legacy = await call(
    path + 'use_state_after=false&org.matrix.msc4222.use_state_after=true',
    a.token,
  );
  assert(legacy.body.rooms.join[a.room].state);
});

for (const unstable of [false, true]) {
  suite.test(`state-after lazy membership retains third-party changes (${unstable ? 'unstable' : 'stable'})`, async () => {
    const suffix = unstable ? 'u' : 's';
    const owner = await fixture('lazy-after-owner-' + suffix);
    const target = await suite.registerTestUser(
      'lazy-after-target-' + suffix,
      'pw',
    );
    const viewer = await suite.registerTestUser(
      'lazy-after-viewer-' + suffix,
      'pw',
    );
    const roomPath = '/_matrix/client/v3/rooms/' +
      encodeURIComponent(owner.room);
    for (const user of [target, viewer]) {
      assertEquals(
        (await call(roomPath + '/invite', owner.token, 'POST', {
          user_id: user.user_id,
        })).status,
        200,
      );
      assertEquals(
        (await call(roomPath + '/join', user.access_token!, 'POST', {})).status,
        200,
      );
    }
    const dialect = unstable ? 'org.matrix.msc4222.' : '';
    const key = dialect + 'state_after';
    const base = '/_matrix/client/v3/sync?set_presence=offline&' + dialect +
      'use_state_after=true';
    const baseline = await call(base, viewer.access_token!);
    const kick = await call(roomPath + '/kick', owner.token, 'POST', {
      user_id: target.user_id,
    });
    assertEquals(kick.status, 200);
    for (const filteredTimeline of [false, true]) {
      const filter = {
        room: {
          state: { lazy_load_members: true },
          timeline: filteredTimeline ? { not_types: ['m.room.member'] } : {},
        },
      };
      const query = base + '&since=' + baseline.body.next_batch + '&filter=' +
        encodeURIComponent(JSON.stringify(filter));
      const response = await call(query, viewer.access_token!);
      assertEquals(response.status, 200);
      const room = response.body.rooms.join[owner.room];
      assertEquals(room.timeline.limited, false);
      assert(
        room[key].events.some((
          event: {
            type: string;
            state_key: string;
            content: { membership?: string };
          },
        ) =>
          event.type === 'm.room.member' &&
          event.state_key === target.user_id &&
          event.content.membership === 'leave'
        ),
        'state-after must retain a changed non-sender membership',
      );
      const excluded = await call(
        query.replace(
          encodeURIComponent(JSON.stringify(filter)),
          encodeURIComponent(JSON.stringify({
            room: {
              ...filter.room,
              state: { lazy_load_members: true, not_types: ['m.room.member'] },
            },
          })),
        ),
        viewer.access_token!,
      );
      assertEquals(
        excluded.body.rooms.join[owner.room][key].events.some((
          event: { type: string },
        ) => event.type === 'm.room.member'),
        false,
      );
    }
  });
}
