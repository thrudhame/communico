import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { SERVER_V13 } from '#tests/fixtures/server-v13.ts';
import { config } from '#engine/config.ts';
import { wireKey } from '#tests/fixtures/e2ee-wire.ts';
import { classifyDeviceDelta } from '#engine/server/remote-device-effect.ts';
import {
  deviceDelta,
  deviceStreamId,
  remoteDeviceSnapshot,
} from '#engine/e2ee-remote.ts';
import {
  acceptDeviceDelta,
  cachedDeviceKeys,
  filterRemoteClaimKeys,
  installDeviceSnapshot,
  isProvablyNextDeviceUpdate,
  recoveryCut,
  remoteKeyCut,
  requireCurrentRemoteKeyCuts,
} from '#engine/server/remote-devices.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { tenantSchema } from '#engine/tenant/index.ts';
import { openStore } from '#engine/store/index.ts';
import {
  deviceListsBetween,
  deviceStreamMax,
  reconcileDeviceRoom,
} from '#engine/server/e2ee.ts';

const user = '@bob:remote.test', observer = '@alice:local.test';
const options = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});
const limits = () => config().e2ee;
const key = (id: string, material = id) => ({
  user_id: user,
  device_id: id,
  algorithms: [],
  keys: { ['ed25519:' + id]: wireKey(material) },
  signatures: {},
});
const delta = (
  stream: number | string,
  prev: (number | string)[],
  id = 'D',
  deleted = false,
) =>
  deviceDelta({
    user_id: user,
    device_id: id,
    stream_id: stream,
    prev_id: prev,
    deleted,
    keys: key(id, String(stream)),
  }, limits());
const snapshot = (stream: number | string, ids = ['D']) =>
  remoteDeviceSnapshot(
    {
      user_id: user,
      stream_id: stream,
      devices: ids.map((id) => ({
        device_id: id,
        keys: key(id, String(stream)),
      })),
    },
    user,
    limits(),
  );

Deno.test('causal identifiers normalize integer/string equality without imposing arithmetic succession', () => {
  assertEquals(deviceStreamId('00012'), '12');
  assertEquals(deviceStreamId(12), '12');
  assertEquals(deviceStreamId('18446744073709551615'), '18446744073709551615');
  for (
    const bad of [1.5, -1, Number.MAX_SAFE_INTEGER + 1, '', '1e3', '1.0', 'x']
  ) assertThrows(() => deviceStreamId(bad));
  assertThrows(() =>
    remoteDeviceSnapshot(
      { user_id: observer, stream_id: 1, devices: [] },
      user,
      limits(),
    )
  );
  assertThrows(() =>
    remoteDeviceSnapshot(
      {
        user_id: user,
        stream_id: 1,
        devices: [
          { device_id: 'D', keys: { ...key('D'), user_id: observer } },
        ],
      },
      user,
      limits(),
    )
  );
});

Deno.test('only known predecessors of a fresh device list prove continuity', function proveDeviceContinuity() {
  const complete = { stale: false, seen: ['8', '10'] };
  assert(isProvablyNextDeviceUpdate(complete, delta(3, [8, 10]), false));
  assert(isProvablyNextDeviceUpdate(complete, delta(3, [8]), false));
  assert(!isProvablyNextDeviceUpdate(complete, delta(3, [10, 11]), false));
  assert(!isProvablyNextDeviceUpdate(complete, delta(3, [8, 9]), false));
  assert(!isProvablyNextDeviceUpdate(complete, delta(3, []), false));
  assert(!isProvablyNextDeviceUpdate(complete, delta(8, [8]), false));
  assert(!isProvablyNextDeviceUpdate(complete, delta(3, [8]), true));
  assert(
    !isProvablyNextDeviceUpdate(
      { ...complete, stale: true },
      delta(3, [8]),
      false,
    ),
  );
});

Deno.test('a key answer cannot cross a tracking or device freshness change', async function fenceRemoteKeyAnswers() {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    const external = await remoteKeyCut(db, user, [], observer);
    assertEquals(external, { revision: null, cached: null, mode: 'direct' });
    await requireCurrentRemoteKeyCuts(
      db,
      observer,
      new Map([[user, external]]),
    );
    await db.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!shared:local',
        [observer, user],
        false,
        null,
        1,
        ['local.test'],
      )
    );
    await acceptDeviceDelta(db, delta(10, []), limits());
    await assertRejects(() =>
      requireCurrentRemoteKeyCuts(db, observer, new Map([[user, external]]))
    );
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(10),
        limits(),
      ),
    );
    const fresh = await remoteKeyCut(db, user, [], observer);
    assertEquals(await remoteKeyCut(db, user, null, observer), {
      ...fresh,
      cached: null,
    });
    assert(fresh.cached);
    await requireCurrentRemoteKeyCuts(db, observer, new Map([[user, fresh]]));
    await acceptDeviceDelta(db, delta(12, [11]), limits());
    await assertRejects(() =>
      requireCurrentRemoteKeyCuts(db, observer, new Map([[user, fresh]]))
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('remote claim publication intersects a changed revision with the current complete list', async function filterClaimsAtCurrentRevision() {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    const claimed = { [user]: { D: { once: 'old' }, KEEP: { once: 'keep' } } };
    const direct = await remoteKeyCut(db, user, null, observer);
    assertEquals(
      await filterRemoteClaimKeys(db, new Map([[user, direct]]), claimed),
      {
        keys: claimed,
        count: 2,
      },
    );
    await acceptDeviceDelta(db, delta(10, []), limits());
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(10, ['D', 'KEEP']),
        limits(),
      ),
    );
    const fresh = await remoteKeyCut(db, user, null, observer);
    const cuts = new Map([[user, fresh]]);
    assertEquals(await filterRemoteClaimKeys(db, cuts, claimed), {
      keys: claimed,
      count: 2,
    });
    await acceptDeviceDelta(db, delta(12, [11], 'D', true), limits());
    assertEquals(await filterRemoteClaimKeys(db, cuts, claimed), {
      keys: {},
      count: 0,
    });
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(12, ['KEEP', 'NEW']),
        limits(),
      ),
    );
    assertEquals(await filterRemoteClaimKeys(db, cuts, claimed), {
      keys: { [user]: { KEEP: claimed[user].KEEP } },
      count: 1,
    });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('remote cache survives restart stale, replaces authoritative lists and applies nonconsecutive causal branches exactly once', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(options(dir), {
    schemas: { server: serverSchema, tenant: tenantSchema },
  });
  try {
    let db = await store.server();
    await db.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!shared:local',
        [observer, user],
        false,
        null,
        1,
        ['local.test'],
      )
    );
    await acceptDeviceDelta(db, delta(10, []), limits());
    assertEquals(
      await db.query('SELECT user_id FROM device_recovery_requests'),
      [{ user_id: user }],
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    await store.close();
    store = await openStore(options(dir), {
      schemas: { server: serverSchema, tenant: tenantSchema },
    });
    db = await store.server();
    assertEquals(
      await db.query('SELECT user_id FROM device_recovery_requests'),
      [{ user_id: user }],
    );
    const cut = await recoveryCut(db, user);
    assert(cut);
    assert(
      await installDeviceSnapshot(
        db,
        cut,
        snapshot('0010', ['D', 'OLD']),
        limits(),
      ),
    );
    await acceptDeviceDelta(db, delta('900', ['00010'], 'A'), limits());
    await acceptDeviceDelta(db, delta(50, [10], 'B'), limits());
    await acceptDeviceDelta(
      db,
      delta('1000', ['900', '50'], 'OLD', true),
      limits(),
    );
    const head = await deviceStreamMax(db);
    await acceptDeviceDelta(db, delta(1000, [900, 50], 'OLD', true), limits());
    assertEquals(await deviceStreamMax(db), head);
    const cached = await cachedDeviceKeys(db, user, [], observer);
    assert(cached);
    assertEquals(Object.keys(cached).sort(), ['A', 'B', 'D']);
    assertEquals((cached.A as { keys: unknown }).keys, {
      'ed25519:A': wireKey('900'),
    });
    assertEquals(
      (await deviceListsBetween(db, observer, 0, head, 'sync')).changed,
      [observer, user],
    );
    // Unknown predecessor cannot turn a gap into a complete cache.
    await acceptDeviceDelta(db, delta(1001, [9999]), limits());
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    const emptyCut = await recoveryCut(db, user);
    assert(emptyCut);
    assert(
      await installDeviceSnapshot(db, emptyCut, snapshot(1001, []), limits()),
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), {});
    // Losing the last room and then rejoining invalidates atomically, even
    // without an intervening origin mutation or an incoming EDU.
    await db.tx((tx) =>
      reconcileDeviceRoom(tx, '!shared:local', [observer], false, null, 2, [
        'local.test',
      ])
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    const leaveCut = (await recoveryCut(db, user))!;
    const leaveHead = await deviceStreamMax(db);
    await acceptDeviceDelta(db, delta(2000, []), limits(), 'local.test');
    assertEquals(await recoveryCut(db, user), leaveCut);
    assertEquals(await deviceStreamMax(db), leaveHead);
    await db.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!shared:local',
        [observer, user],
        false,
        null,
        3,
        ['local.test'],
      )
    );
    assertEquals(
      await installDeviceSnapshot(db, leaveCut, snapshot(1001), limits()),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('PAIR503: recovery cannot publish a snapshot behind a held device rename', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  const named = (stream: number, name: string) =>
    remoteDeviceSnapshot(
      {
        user_id: user,
        stream_id: stream,
        devices: [{
          device_id: 'D',
          device_display_name: name,
          keys: key('D'),
        }],
      },
      user,
      limits(),
    );
  const rename = (stream: number, prev: number[], name: string) =>
    deviceDelta({
      user_id: user,
      device_id: 'D',
      stream_id: stream,
      prev_id: prev,
      device_display_name: name,
      keys: key('D'),
    }, limits());
  try {
    const db = await store.server();
    await db.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!shared:local',
        [observer, user],
        false,
        null,
        1,
        ['local.test'],
      )
    );
    const initial = await recoveryCut(db, user);
    assert(initial);
    assert(await installDeviceSnapshot(db, initial, named(2, 'Old'), limits()));
    // Hold a snapshot request open across the rename. The missing
    // predecessor 3 prevents the receiver from replaying 5 over cut 2.
    await acceptDeviceDelta(db, delta(1, []), limits());
    const cut = await recoveryCut(db, user);
    assert(cut);
    await acceptDeviceDelta(db, rename(5, [3], 'New'), limits());
    assertEquals(
      await installDeviceSnapshot(db, cut, named(2, 'Old'), limits()),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    const name = async () => {
      const cached = await cachedDeviceKeys(db, user, [], observer);
      return (cached?.D as { unsigned: unknown })?.unsigned;
    };
    const fresh = (await recoveryCut(db, user))!;
    assertEquals(
      await installDeviceSnapshot(db, fresh, named(3, 'Old'), limits()),
      false,
    );
    assert(await installDeviceSnapshot(db, fresh, named(5, 'New'), limits()));
    assertEquals(await name(), { device_display_name: 'New' });

    await acceptDeviceDelta(db, rename(8, [5, 7], 'Newest'), limits());
    const gap = await recoveryCut(db, user);
    assert(gap);
    assertEquals(
      await installDeviceSnapshot(db, gap, named(3, 'Old'), limits()),
      false,
    );
    // Even a fresh request cannot settle against a *proved* older snapshot.
    assertEquals(
      await installDeviceSnapshot(db, gap, named(5, 'New'), limits()),
      false,
    );
    // Unfamiliar stream IDs can be authoritative after a gap, even if their
    // numeric value is smaller. Matrix uses predecessor IDs, not arithmetic.
    assert(await installDeviceSnapshot(db, gap, named(1, 'Newest'), limits()));
    assertEquals(await name(), { device_display_name: 'Newest' });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a replaced device cut remembers applied deltas without using them as replay predecessors', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    let db = await store.server();
    const recover = async (stream: number, ids: string[]) => {
      const cut = await recoveryCut(db, user);
      assert(cut);
      return await installDeviceSnapshot(
        db,
        cut,
        snapshot(stream, ids),
        limits(),
      );
    };
    await acceptDeviceDelta(db, delta(10, []), limits());
    assert(await recover(10, ['OLD']));
    const applied = delta(20, [10], 'OLD');
    await acceptDeviceDelta(db, applied, limits());
    const old = (await cachedDeviceKeys(db, user, [], observer))?.OLD;
    assertEquals((old as { keys: unknown }).keys, {
      'ed25519:OLD': wireKey('20'),
    });
    await acceptDeviceDelta(db, delta(40, [30]), limits());
    assert(await recover(40, ['D']));
    await store.close();
    store = await openStore(options(dir), {
      schemas: { server: serverSchema },
    });
    db = await store.server();
    const head = await deviceStreamMax(db);

    // The duplicate must not enqueue recovery or resurrect the removed key.
    await acceptDeviceDelta(db, applied, limits());
    assertEquals(await recoveryCut(db, user), null);
    assertEquals(await deviceStreamMax(db), head);
    const cached = await cachedDeviceKeys(db, user, [], observer);
    assert(cached);
    assertEquals(Object.keys(cached), ['D']);

    // The origin announced an old snapshot's matching ordinary EDU only
    // after a newer complete view was installed. It must not reopen recovery.
    await acceptDeviceDelta(db, delta(10, [8], 'OLD'), limits());
    assertEquals(await recoveryCut(db, user), null);
    assertEquals(await deviceStreamMax(db), head);

    // Deduplication must not make a different update linked only to a retired
    // cut safe to apply or replay over the current snapshot.
    await acceptDeviceDelta(db, delta(25, [20], 'OLD'), limits());
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assertEquals(await recover(20, ['OLD']), false);
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assert(await recover(40, ['D']));
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], observer))!),
      [
        'D',
      ],
    );
    // Settlement isn't a causal predecessor, including after another gap.
    await acceptDeviceDelta(db, delta(27, [25], 'OLD'), limits());
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    // An unfamiliar cut can still be authoritative, regardless of its order.
    assert(await recover(5, ['D']));
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], observer))!),
      [
        'D',
      ],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a fresh repeat of a device snapshot settles a superseded delta and a reused reset ID', async function settleDeviceHints() {
  const dir = await Deno.makeTempDir();
  let store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    let db = await store.server();
    const held = snapshot(50);
    await acceptDeviceDelta(db, delta(10, []), limits());
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        held,
        limits(),
      ),
    );
    const baseline = await cachedDeviceKeys(db, user, [], observer);
    const notices = await deviceStreamMax(db);
    const late = delta(20, [10], 'REMOVED');
    await acceptDeviceDelta(db, late, limits());
    const beforeReset = await recoveryCut(db, user);
    assert(beforeReset);
    await acceptDeviceDelta(db, delta(50, [], 'REMOVED', true), limits());
    assertEquals(
      await installDeviceSnapshot(db, beforeReset, held, limits()),
      false,
      'an overlapping reset must fence even a response with the same stream ID',
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    const fresh = await recoveryCut(db, user);
    assert(fresh);
    assert(await installDeviceSnapshot(db, fresh, held, limits()));
    assertEquals(await cachedDeviceKeys(db, user, [], observer), baseline);
    assertEquals(await deviceStreamMax(db), notices);
    assertEquals(
      await db.query('SELECT user_id FROM device_recovery_requests'),
      [],
    );
    await store.close();
    store = await openStore(options(dir), {
      schemas: { server: serverSchema },
    });
    db = await store.server();
    await acceptDeviceDelta(db, late, limits());
    assertEquals(
      await recoveryCut(db, user),
      null,
      'the settled delta is deduplicated',
    );

    await acceptDeviceDelta(db, delta(50, [], 'REMOVED', true), limits());
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    const afterReset = await recoveryCut(db, user);
    assert(afterReset);
    await acceptDeviceDelta(db, delta(60, [50], 'NEW'), limits());
    assertEquals(
      await installDeviceSnapshot(db, afterReset, held, limits()),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(60, ['D', 'NEW']),
        limits(),
      ),
    );
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], observer))!),
      [
        'D',
        'NEW',
      ],
    );
    assertEquals(await deviceStreamMax(db), notices + 1);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('PAIR503: a gapped update wakes sync once, when its recovery publishes the new keys', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    await db.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!shared:local',
        [observer, user],
        false,
        null,
        1,
        ['local.test'],
      )
    );
    const initial = await recoveryCut(db, user);
    assert(initial);
    assert(await installDeviceSnapshot(db, initial, snapshot(2), limits()));
    const before = await deviceStreamMax(db);

    // The update arrives before its predecessor, and recovery is held. This
    // gap cannot publish a second change when the same update is recovered.
    await acceptDeviceDelta(db, delta(5, [3]), limits());
    assertEquals(await deviceStreamMax(db), before);
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    const recovered = await recoveryCut(db, user);
    assert(recovered);
    assert(await installDeviceSnapshot(db, recovered, snapshot(5), limits()));
    const announced = await deviceStreamMax(db);
    assertEquals(announced, before + 1);
    assertEquals(
      (await deviceListsBetween(db, observer, before, announced, 'sync'))
        .changed,
      [user],
    );

    // A client that sampled that wake cannot mistake recovery of the first
    // update for the next one. Only release the rename after that read.
    await acceptDeviceDelta(db, delta(9, [5]), limits());
    assertEquals(
      (await deviceListsBetween(
        db,
        observer,
        announced,
        await deviceStreamMax(db),
        'sync',
      )).changed,
      [user],
    );
    assertEquals((await cachedDeviceKeys(db, user, [], observer))?.D, {
      ...key('D', '9'),
      unsigned: {},
    });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('PAIR503: an oversized delta notifies only when its keys become queryable', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    const small = { ...limits(), maxkeys: 1 };
    await db.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!shared:local',
        [observer, user],
        false,
        null,
        1,
        [
          'local.test',
        ],
      )
    );
    const first = await recoveryCut(db, user);
    assert(first);
    assert(await installDeviceSnapshot(db, first, snapshot(10), small));
    const published = await deviceStreamMax(db);
    const initialKeys = await cachedDeviceKeys(db, user, [], observer);
    assert(initialKeys);

    await acceptDeviceDelta(db, delta(20, [10], 'B'), small);
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assertEquals(await deviceStreamMax(db), published);
    const cut = await recoveryCut(db, user);
    assert(cut);
    // Recovery now has room to publish the same candidate rejected on ingress.
    const next = snapshot(20, ['B']);
    next.devices.push(snapshot(10).devices[0]);
    assert(await installDeviceSnapshot(db, cut, next, limits()));
    const current = await deviceStreamMax(db);
    assertEquals(current, published + 1);
    assertEquals(
      (await deviceListsBetween(db, observer, published, current, 'sync'))
        .changed,
      [user],
    );
    const currentKeys = await cachedDeviceKeys(db, user, [], observer);
    assert(currentKeys);
    assertEquals(Object.keys(currentKeys).sort(), ['B', 'D']);
    assertEquals(currentKeys.D, initialKeys.D);
    assertEquals((currentKeys.B as { keys: unknown }).keys, {
      'ed25519:B': wireKey('20'),
    });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('v9 lazy-recovery upgrade retains hinted retries and leaves membership-only state dormant', async () => {
  const dir = await Deno.makeTempDir();
  const previous = {
    version: 9,
    apply: async (db: Parameters<typeof serverSchema.apply>[0]) => {
      await db.exec(SERVER_V13);
      await db.exec(
        'DROP TABLE federation_join_attempts; DROP TABLE remote_signing_keys; DROP TABLE public_signing_keys; DROP TABLE device_recovery_requests',
      );
    },
  };
  let store = await openStore(options(dir), { schemas: { server: previous } });
  try {
    let db = await store.server();
    await db.exec(
      "INSERT INTO remote_device_users VALUES('@dormant:r',NULL,1,0,0,0,'[]','[]'),('@hint:r',NULL,1,1,123,1,'[]','[]');",
    );
    await store.close();
    store = await openStore(options(dir), {
      schemas: { server: serverSchema },
    });
    db = await store.server();
    assertEquals(
      await db.query('SELECT user_id FROM device_recovery_requests'),
      [{ user_id: '@hint:r' }],
    );
    assertEquals(
      (await db.query(
        "SELECT retry_at,failures FROM remote_device_users WHERE user_id='@hint:r'",
      ))[0],
      { retry_at: 123, failures: 1 },
    );
    await store.close();
    store = await openStore(options(dir), {
      schemas: { server: serverSchema },
    });
    assertEquals(
      await (await store.server()).query(
        'SELECT user_id FROM device_recovery_requests',
      ),
      [{ user_id: '@hint:r' }],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('reset hints and empty snapshots do not repeat a join notification; authoritative key changes do', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    await db.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!reset:local',
        [observer, user],
        false,
        null,
        1,
        ['local.test'],
      )
    );
    const joined = await deviceStreamMax(db);
    const reset = (stream: number) =>
      deviceDelta({
        user_id: user,
        device_id: 'NO_KEYS',
        stream_id: stream,
        prev_id: [],
      }, limits());
    await acceptDeviceDelta(db, reset(10), limits());
    assertEquals(
      await deviceStreamMax(db),
      joined,
      'a reset is a recovery hint, not an additional key mutation',
    );
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(10, []),
        limits(),
      ),
    );
    assertEquals(
      await deviceStreamMax(db),
      joined,
      'learning an empty authoritative list must not fabricate a mutation',
    );
    await acceptDeviceDelta(db, reset(20), limits());
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(20),
        limits(),
      ),
    );
    const changed = await deviceStreamMax(db);
    assert(changed > joined);
    assertEquals(
      (await deviceListsBetween(db, observer, joined, changed, 'sync')).changed,
      [user],
    );
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], observer))!),
      ['D'],
    );
    await acceptDeviceDelta(db, reset(30), limits());
    const same = { ...snapshot(20), stream: '30' };
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        same,
        limits(),
      ),
    );
    assertEquals(
      await deviceStreamMax(db),
      changed,
      'a new causal anchor with identical public material is not a key change',
    );
    await acceptDeviceDelta(db, reset(40), limits());
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(40, []),
        limits(),
      ),
    );
    assert(
      (await deviceStreamMax(db)) > changed,
      'removing the last key must notify',
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), {});
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('snapshot race never overwrites a newer invalidation, even when updates could be replayed', async function fenceRacingSnapshots() {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    await acceptDeviceDelta(db, delta(10, []), limits());
    const first = (await recoveryCut(db, user))!;
    await acceptDeviceDelta(db, delta(20, [10], 'LATE'), limits());
    assertEquals(
      await installDeviceSnapshot(db, first, snapshot(10), limits()),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(20, ['D', 'LATE']),
        limits(),
      ),
    );
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], observer))!).sort(),
      ['D', 'LATE'],
    );
    await acceptDeviceDelta(db, delta(30, []), limits());
    const older = (await recoveryCut(db, user))!;
    await acceptDeviceDelta(db, delta(40, [], 'NEW'), limits());
    assertEquals(
      await installDeviceSnapshot(db, older, snapshot(30), limits()),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    const newer = (await recoveryCut(db, user))!;
    assert(
      await installDeviceSnapshot(db, newer, snapshot(40, ['NEW']), limits()),
    );
    assertEquals(
      await installDeviceSnapshot(db, older, snapshot(30), limits()),
      false,
    );
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], observer))!),
      ['NEW'],
    );
    await acceptDeviceDelta(db, delta(50, []), limits());
    const overlap = (await recoveryCut(db, user))!;
    await acceptDeviceDelta(db, delta(60, [50], 'BEFORE'), limits());
    await acceptDeviceDelta(db, delta(70, [60], 'AT'), limits());
    await acceptDeviceDelta(db, delta(80, [70], 'AFTER'), limits());
    assertEquals(
      await installDeviceSnapshot(db, overlap, snapshot(70, ['AT']), limits()),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(80, ['AFTER', 'AT']),
        limits(),
      ),
    );
    const covered = (await cachedDeviceKeys(db, user, [], observer))!;
    assertEquals(Object.keys(covered).sort(), ['AFTER', 'AT']);
    assertEquals((covered.AT as { keys: unknown }).keys, {
      'ed25519:AT': wireKey('80'),
    });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('mixed linked and unlinked updates stay stale until a fresh complete snapshot', async function recoverMixedDeviceUpdates() {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    await acceptDeviceDelta(db, delta(10, []), limits());
    const held = snapshot(10, ['OLD']);
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        held,
        limits(),
      ),
    );
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], observer))!),
      [
        'OLD',
      ],
    );
    const removed = delta(30, [15], 'OLD', true);
    await acceptDeviceDelta(db, removed, limits());
    await acceptDeviceDelta(db, delta(20, [10], 'NEW'), limits());
    const mixed = (await recoveryCut(db, user))!;
    const installed = await installDeviceSnapshot(db, mixed, held, limits());
    assertEquals(
      (await remoteKeyCut(db, user, [], observer)).cached,
      null,
      'replaying NEW must not publish OLD while its deletion is unresolved',
    );
    assertEquals(installed, false);
    assertEquals(await recoveryCut(db, user), mixed);

    // A redelivery also fences an in-flight opaque cut.
    await acceptDeviceDelta(db, removed, limits());
    assertEquals(
      await installDeviceSnapshot(db, mixed, snapshot(40, ['NEW']), limits()),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, ['OLD'], observer), null);

    // Discover the missing ancestor. Its snapshot still cannot answer.
    await acceptDeviceDelta(db, delta(15, [20], 'BRIDGE'), limits());
    const retry = (await recoveryCut(db, user))!;
    assertEquals(
      await installDeviceSnapshot(
        db,
        retry,
        snapshot(15, ['OLD', 'NEW', 'BRIDGE']),
        limits(),
      ),
      false,
    );
    assert(
      await installDeviceSnapshot(
        db,
        retry,
        snapshot(30, ['BRIDGE', 'NEW']),
        limits(),
      ),
    );
    assertEquals(await recoveryCut(db, user), null);
    const result = (await cachedDeviceKeys(db, user, [], observer))!;
    assertEquals(Object.keys(result), ['BRIDGE', 'NEW']);
    await acceptDeviceDelta(db, delta(50, [30], 'NEXT'), limits());
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], observer))!),
      [
        'BRIDGE',
        'NEW',
        'NEXT',
      ],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('redelivered deletion fences an in-flight snapshot but cannot overwrite a fresh recreation', async function recoverSiblingDeviceRecreation() {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    await acceptDeviceDelta(db, delta(10, []), limits());
    const held = snapshot(10, ['D']);
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        held,
        limits(),
      ),
    );
    await acceptDeviceDelta(db, delta(11, []), limits());
    const removed = delta(20, [10], 'D', true);
    await acceptDeviceDelta(db, removed, limits());
    await acceptDeviceDelta(db, delta(30, [10], 'D'), limits());
    const cut = (await recoveryCut(db, user))!;
    await acceptDeviceDelta(db, removed, limits());
    assertEquals(
      await installDeviceSnapshot(db, cut, snapshot(30), limits()),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(30),
        limits(),
      ),
    );
    const served = await cachedDeviceKeys(db, user, [], observer);
    assert(served);
    assertEquals((served.D as { keys: unknown } | undefined)?.keys, {
      'ed25519:D': wireKey('30'),
    }, 'redelivery must not remove recreated D');
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('device recovery does not load or replay any pending update payloads', async function recoverReverseDeviceChain() {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    const last = 40;
    for (let stream = last; stream >= 2; stream--) {
      await acceptDeviceDelta(db, delta(stream, [stream - 1]), limits());
    }
    const cut = (await recoveryCut(db, user))!;
    const held = snapshot(1);
    const reads = new Map<string, number>();
    const parse = JSON.parse;
    JSON.parse = function trackPendingPredecessors(...args) {
      const value = parse(...args);
      if (value?.user !== user || !Array.isArray(value.prev)) return value;
      const prev = value.prev;
      reads.set(value.stream, 0);
      return Object.defineProperty(value, 'prev', {
        get: function countPredecessorVisit() {
          reads.set(value.stream, reads.get(value.stream)! + 1);
          return prev;
        },
      });
    };
    try {
      assertEquals(await installDeviceSnapshot(db, cut, held, limits()), false);
      assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
      assert(await installDeviceSnapshot(db, cut, snapshot(last), limits()));
    } finally {
      JSON.parse = parse;
    }
    assertEquals(reads.size, 0);
    const result = (await cachedDeviceKeys(db, user, [], observer))!;
    assertEquals((result.D as { keys: unknown }).keys, {
      'ed25519:D': wireKey(String(last)),
    });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('after a gap the origin, not local branch arrival order, determines key material', async function recoverOrderedDeviceJoin() {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    await acceptDeviceDelta(db, delta(8, [2, 3]), limits());
    for (let stream = 2; stream <= 5; stream++) {
      await acceptDeviceDelta(db, delta(stream, [1]), limits());
    }
    const cut = (await recoveryCut(db, user))!;
    assertEquals(
      await installDeviceSnapshot(db, cut, snapshot(1), limits()),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assert(await installDeviceSnapshot(db, cut, snapshot(9), limits()));
    const result = (await cachedDeviceKeys(db, user, [], observer))!;
    assertEquals((result.D as { keys: unknown }).keys, {
      'ed25519:D': wireKey('9'),
    });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('freshness fences survive beyond the key limit; supported v7 upgrade preserves reliable delivery', async function retainDeviceRecoveryObservations() {
  const dir = await Deno.makeTempDir();
  let store = await openStore(options(dir), {
    schemas: {
      server: {
        version: 7,
        apply: async (db) => {
          await db.exec(SERVER_V13);
          await db.exec(
            'DROP TABLE federation_join_attempts; DROP TABLE remote_signing_keys; DROP TABLE public_signing_keys; DROP TABLE device_recovery_requests; DROP TABLE device_subscriptions; DROP TABLE remote_device_keys; DROP TABLE remote_device_users;',
          );
        },
      },
    },
  });
  try {
    await (await store.server()).execute(
      "INSERT INTO edu_outbox VALUES('kept','remote.test','m.test','{}','pending',1)",
    );
    await store.close();
    store = await openStore(options(dir), {
      schemas: { server: serverSchema },
    });
    let db = await store.server();
    assertEquals(
      (await db.query("SELECT v FROM meta WHERE k='schema_version'"))[0].v,
      String(serverSchema.version),
    );
    assertEquals(
      (await db.query('SELECT source FROM edu_outbox'))[0].source,
      'kept',
    );
    const small = { ...limits(), maxkeys: 2 };
    await acceptDeviceDelta(db, delta(10, []), small);
    const old = (await recoveryCut(db, user))!;
    for (let i = 1; i <= 5; i++) {
      await acceptDeviceDelta(db, delta(i + 10, [i + 9]), small);
    }
    await store.close();
    store = await openStore(options(dir), {
      schemas: { server: serverSchema },
    });
    db = await store.server();
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assertEquals(
      await installDeviceSnapshot(db, old, snapshot(10), small),
      false,
    );
    const cut = (await recoveryCut(db, user))!;
    assertEquals(
      await installDeviceSnapshot(db, cut, snapshot(10), small),
      false,
    );
    assert(
      await installDeviceSnapshot(db, cut, snapshot(15, ['A', 'B']), small),
    );
    await acceptDeviceDelta(db, delta(16, [15], 'C'), small);
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a reset cannot reinstall a cut already proved older than a recovered removal', async function rejectSupersededSnapshot() {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    await acceptDeviceDelta(db, delta(10, []), limits());
    await acceptDeviceDelta(db, delta(20, [10]), limits());
    await acceptDeviceDelta(db, delta(30, [20], 'D', true), limits());
    await acceptDeviceDelta(db, delta(40, [30], 'NEW'), limits());
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(40, ['NEW']),
        limits(),
      ),
    );
    await acceptDeviceDelta(db, delta(40, []), limits());
    assertEquals(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(20),
        limits(),
      ),
      false,
    );
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(40, ['NEW']),
        limits(),
      ),
    );
    await acceptDeviceDelta(db, delta(30, [20], 'D', true), limits());
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], observer))!),
      ['NEW'],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a fresh authoritative checkpoint may contain a recreated key after a gapped removal', async function recoverRecreatedKey() {
  const dir = await Deno.makeTempDir();
  const store = await openStore(options(dir), {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    await acceptDeviceDelta(db, delta(10, []), limits());
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        snapshot(10),
        limits(),
      ),
    );
    await acceptDeviceDelta(db, { ...delta(30, [15]), key: null }, limits());
    const oldRequest = (await recoveryCut(db, user))!;
    await acceptDeviceDelta(db, delta(35, [30]), limits());
    assertEquals(await cachedDeviceKeys(db, user, [], observer), null);
    const current = snapshot(40);
    assertEquals(
      await installDeviceSnapshot(db, oldRequest, current, limits()),
      false,
    );
    assert(
      await installDeviceSnapshot(
        db,
        (await recoveryCut(db, user))!,
        current,
        limits(),
      ),
    );
    const served = (await cachedDeviceKeys(db, user, [], observer))!;
    assertEquals((served.D as { keys: unknown }).keys, {
      'ed25519:D': wireKey('40'),
    });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('remote key effects distinguish reset, create, replace, no change and both forms of removal', function classifyRemoteKeyEffects() {
  const create = delta(2, [1]);
  const omitted = { ...create, key: null };
  assertEquals(classifyDeviceDelta(create).kind, 'create');
  assertEquals(classifyDeviceDelta(delta(3, [2]), create.key!), {
    kind: 'replace',
    key: delta(3, [2]).key!,
    removedDevice: null,
  });
  assertEquals(classifyDeviceDelta(create, create.key!), {
    kind: 'unchanged',
    removedDevice: null,
  });
  assertEquals(classifyDeviceDelta(omitted, create.key!), {
    kind: 'remove-by-omission',
    removedDevice: 'D',
  });
  assertEquals(classifyDeviceDelta(delta(4, [3], 'D', true)), {
    kind: 'explicit-delete',
    removedDevice: 'D',
  });
  assertEquals(classifyDeviceDelta({ ...omitted, deleted: true, prev: [] }), {
    kind: 'reset',
    removedDevice: null,
  });
});

Deno.test('legacy device recovery migration keeps the invalidation and only exact stream evidence', async function migrateDeviceSnapshotRecovery() {
  const dir = await Deno.makeTempDir();
  const oldSchema = {
    version: 66,
    async apply(db: Parameters<typeof serverSchema.apply>[0]) {
      await serverSchema.apply(db);
      await db.exec(
        "DROP TABLE remote_device_stream_history; ALTER TABLE remote_device_users ADD COLUMN pending TEXT NOT NULL DEFAULT '[]';",
      );
    },
  };
  let store = await openStore(options(dir), { schemas: { server: oldSchema } });
  try {
    const db = await store.server();
    const removed = delta(30, [15], 'OLD', true);
    const omitted = { ...delta(35, [15], 'KEYLESS'), key: null };
    const reset = delta(30, []);
    await db.execute(
      'INSERT INTO remote_device_users(user_id,anchor,stale,revision,retry_at,failures,seen,pending) VALUES(?,\'10\',1,4,0,0,\'[["1"],["2"],"10"]\',?)',
      [
        user,
        JSON.stringify([
          { revision: 1, delta: removed },
          { revision: 2, delta: reset },
          { revision: 3, delta: reset },
          { revision: 4, delta: omitted },
        ]),
      ],
    );
    await store.close();
    store = await openStore(options(dir), {
      schemas: { server: serverSchema },
    });
    const migrated = await store.server();
    const rows = await migrated.query(
      'SELECT stream,observed,superseded FROM remote_device_stream_history WHERE user_id=? ORDER BY stream',
      [user],
    );
    assertEquals(
      rows,
      [
        { stream: '1', observed: 1, superseded: 1 },
        { stream: '10', observed: 1, superseded: 0 },
        { stream: '15', observed: 0, superseded: 1 },
        { stream: '2', observed: 1, superseded: 0 },
        { stream: '30', observed: 1, superseded: 0 },
        { stream: '35', observed: 1, superseded: 0 },
      ],
    );
    const cut = await recoveryCut(migrated, user);
    assert(cut);
    assertEquals(cut.revision, 5);
    assertEquals(await cachedDeviceKeys(migrated, user, [], observer), null);
    assertEquals(
      await migrated.query('SELECT user_id FROM device_recovery_requests'),
      [{ user_id: user }],
    );
    assertEquals(
      await installDeviceSnapshot(
        migrated,
        cut,
        snapshot(1, ['KEYLESS']),
        limits(),
      ),
      false,
    );
    assertEquals(
      await installDeviceSnapshot(
        migrated,
        cut,
        snapshot(15, ['OLD', 'KEYLESS']),
        limits(),
      ),
      false,
    );
    assert(
      await installDeviceSnapshot(migrated, cut, snapshot(35, []), limits()),
    );
    assertEquals(await cachedDeviceKeys(migrated, user, [], observer), {});
    assertEquals(
      await migrated.query(
        "SELECT name FROM sqlite_master WHERE name='remote_device_pending'",
      ),
      [],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
