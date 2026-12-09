import { assert, assertEquals, assertRejects } from '@std/assert';
import { wireKey } from '#tests/fixtures/e2ee-wire.ts';
import { httpSuite, startHttp } from '#tests/http-app.ts';
import { fedCaller, remoteServer } from '#tests/http-federation.ts';
import { theApp } from '#engine/app.ts';
import { reconcileDeviceRoom } from '#engine/server/e2ee.ts';
import { config, setConfigForTests } from '#engine/config.ts';
import { resetCaCertsForTests } from '#engine/federation/client.ts';
import { startFakeServer } from '#tests/federation/fake-server.ts';
import {
  acceptDeviceDelta,
  cachedDeviceKeys,
} from '#engine/server/remote-devices.ts';
import { deviceDelta } from '#engine/e2ee-remote.ts';
import { deviceListService } from '#engine/federation/device-lists.ts';

const suite = httpSuite('HTTP causal device cache');

Deno.test('device recovery: a local revision fence schedules retry without charging the peer', async () => {
  const previous = config().federation;
  setConfigForTests({ federation: { cacerts: ['tests/fixtures/tls/ca.crt'] } });
  resetCaCertsForTests();
  const http = await startHttp();
  let user = '', calls = 0;
  const fake = await startFakeServer({
    ourKeyDoc: () =>
      Promise.resolve({
        server_name: http.app.tenant.serverName,
        verify_keys: {
          [http.app.tenant.keyId]: { key: http.app.tenant.publicB64 },
        },
      }),
    handlers: (req) => {
      if (!req.path.includes('/user/devices/')) return null;
      return (async () => {
        calls++;
        if (calls === 1) {
          await acceptDeviceDelta(
            http.app.server,
            deviceDelta({
              user_id: user,
              device_id: 'D',
              stream_id: 20,
              prev_id: [],
            }, config().e2ee),
            config().e2ee,
          );
        }
        return Response.json({
          user_id: user,
          stream_id: calls === 1 ? 1 : 20,
          devices: [],
        });
      })();
    },
  });
  user = '@remote:' + fake.name;
  try {
    const a = await http.registerTestUser('fenced-recovery', 'pw');
    await http.app.server.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!fenced:local',
        [a.user_id, user],
        false,
        null,
        1,
        [http.app.tenant.serverName],
      )
    );
    const before = Date.now();
    await http.app.deviceLists.recover(user);
    const [row] = await http.app.server.query(
      'SELECT retry_at,failures,stale FROM remote_device_users WHERE user_id=?',
      [user],
    );
    assert(
      Number(row.retry_at) > before,
      'fenced recovery must schedule a future local retry',
    );
    assertEquals(row.failures, 0);
    assertEquals(row.stale, 1);
    http.app.deviceLists.start();
    const until = Date.now() + 5000;
    while (
      await cachedDeviceKeys(http.app.server, user, [], a.user_id) === null
    ) {
      assert(Date.now() < until, 'fenced recovery did not eventually install');
      await new Promise((r) => setTimeout(r, 20));
    }
    assertEquals(calls, 2);
    assertEquals(
      await http.app.server.query(
        'SELECT failures,retry_at FROM remote_device_users WHERE user_id=?',
        [user],
      ),
      [{ failures: 0, retry_at: 0 }],
    );
  } finally {
    await http.close();
    await fake.close();
    setConfigForTests({ federation: previous });
    resetCaCertsForTests();
  }
});

Deno.test('device recovery: cancellation is subscriber-owned and does not back off the origin', async () => {
  const previous = config().federation;
  setConfigForTests({ federation: { cacerts: ['tests/fixtures/tls/ca.crt'] } });
  resetCaCertsForTests();
  const http = await startHttp();
  let user = '',
    release: (() => void) | undefined,
    entered: (() => void) | undefined;
  const fake = await startFakeServer({
    ourKeyDoc: () =>
      Promise.resolve({
        server_name: http.app.tenant.serverName,
        verify_keys: {
          [http.app.tenant.keyId]: { key: http.app.tenant.publicB64 },
        },
      }),
    handlers: (req) => {
      if (!req.path.includes('/user/devices/')) return null;
      return (async () => {
        entered?.();
        await new Promise<void>((r) => {
          release = r;
        });
        return Response.json({ user_id: user, stream_id: 1, devices: [] });
      })();
    },
  });
  user = '@remote:' + fake.name;
  try {
    const a = await http.registerTestUser('cancel-recovery', 'pw');
    await http.app.server.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!cancel:local',
        [a.user_id, user],
        false,
        null,
        1,
        [http.app.tenant.serverName],
      )
    );
    const first = new AbortController();
    const arrived = new Promise<void>((r) => {
      entered = r;
    });
    const work = http.app.deviceLists.recover(user, first.signal);
    await arrived;
    const second = http.app.deviceLists.recover(user);
    const rejected = assertRejects(
      () => work,
      DOMException,
      'cancel subscriber',
    );
    first.abort(new DOMException('cancel subscriber', 'AbortError'));
    await rejected;
    release!();
    await second;
    assertEquals(
      await cachedDeviceKeys(http.app.server, user, [], a.user_id),
      {},
    );
    assertEquals(
      (await http.app.server.query(
        'SELECT failures FROM remote_device_users WHERE user_id=?',
        [user],
      ))[0].failures,
      0,
    );
  } finally {
    release?.();
    await http.close();
    await fake.close();
    setConfigForTests({ federation: previous });
    resetCaCertsForTests();
  }
});
suite.test('a device-list gap invalidates the shared peer without a premature sync notice and ignores spoofing', async () => {
  const a = await suite.registerTestUser('resync-client', 'pw');
  const remote = await remoteServer();
  const user = '@bob:' + remote.name;
  await theApp().server.tx((tx) =>
    reconcileDeviceRoom(tx, '!cache:local', [a.user_id, user], false, null, 1, [
      theApp().tenant.serverName,
    ])
  );
  const sync = async (since = '') => {
    const r = await suite.matrix(
      new Request(
        'http://x/_matrix/client/v3/sync' + (since ? '?since=' + since : ''),
        { headers: { authorization: 'Bearer ' + a.access_token } },
      ),
    );
    assertEquals(r.status, 200);
    return await r.json();
  };
  const before = await sync();
  const call = fedCaller(suite.matrix, remote);
  const send = async (subject: string, id: string) => {
    const r = await call('PUT', '/_matrix/federation/v1/send/' + id, {
      origin: remote.name,
      origin_server_ts: Date.now(),
      pdus: [],
      edus: [{
        edu_type: 'm.device_list_update',
        content: {
          user_id: subject,
          device_id: 'D',
          stream_id: 10,
          prev_id: [9],
        },
      }],
    });
    assertEquals(r.status, 200);
  };
  await send(user, 'real');
  const after = await sync(before.next_batch);
  // Like Synapse's DeviceListUpdater, a gap marks the cache stale; only
  // publication of a recovered view notifies sync. This peer cannot resync.
  assertEquals(after.device_lists.changed, []);
  const [stale] = await theApp().server.query(
    'SELECT stale FROM remote_device_users WHERE user_id=?',
    [user],
  );
  assertEquals(stale, { stale: 1 });
  await send(a.user_id, 'spoof');
  const spoof = await sync(after.next_batch);
  assertEquals(spoof.device_lists.changed, []);
});

Deno.test('PAIR503: querying a stale device list attempts recovery and never returns a pending deletion', async function queryStaleDeviceList() {
  const previous = config().federation;
  setConfigForTests({ federation: { cacerts: ['tests/fixtures/tls/ca.crt'] } });
  resetCaCertsForTests();
  const http = await startHttp();
  let user = '', available = true, snapshots = 0, queries = 0;
  let snapshotStream = 2, includeOld = true;
  function oldKey() {
    return {
      user_id: user,
      device_id: 'D',
      algorithms: [],
      keys: { 'ed25519:D': wireKey('old') },
      signatures: {},
    };
  }
  const unavailable = () =>
    Response.json({ errcode: 'M_UNAVAILABLE' }, { status: 503 });
  const fake = await startFakeServer({
    ourKeyDoc: () =>
      Promise.resolve({
        server_name: http.app.tenant.serverName,
        verify_keys: {
          [http.app.tenant.keyId]: { key: http.app.tenant.publicB64 },
        },
      }),
    handlers: (req) => {
      if (req.path.includes('/user/devices/')) {
        snapshots++;
        return available
          ? Response.json({
            user_id: user,
            stream_id: snapshotStream,
            devices: includeOld
              ? [{
                device_id: 'D',
                device_display_name: 'Old',
                keys: oldKey(),
              }]
              : [],
          })
          : unavailable();
      }
      if (req.path.endsWith('/user/keys/query')) {
        queries++;
        return Response.json({
          device_keys: { [user]: { D: oldKey() } },
        });
      }
      return null;
    },
  });
  let demand: ReturnType<typeof deviceListService> | undefined;
  try {
    user = '@bob:' + fake.name;
    const local = await http.registerTestUser('stale-keys-client', 'pw');
    const query = async () => {
      const response = await http.matrix(
        new Request('http://x/_matrix/client/v3/keys/query', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + local.access_token },
          body: JSON.stringify({ device_keys: { [user]: [] } }),
        }),
      );
      assertEquals(response.status, 200);
      return await response.json();
    };
    await http.app.deviceLists.stop();
    demand = deviceListService(
      http.app.server,
      http.app.tenant,
      http.app.federationEdus,
    );
    http.app.deviceLists.recover = demand.recover;
    await http.app.server.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!stale:local',
        [local.user_id, user],
        false,
        null,
        1,
        [http.app.tenant.serverName],
      )
    );
    assertEquals(
      (await query()).device_keys[user].D.unsigned.device_display_name,
      'Old',
    );
    assertEquals(snapshots, 1);
    available = false;
    await acceptDeviceDelta(
      http.app.server,
      deviceDelta({
        user_id: user,
        device_id: 'D',
        stream_id: 5,
        prev_id: [3],
        device_display_name: 'New',
      }, config().e2ee),
      config().e2ee,
    );
    const result = await query();
    assertEquals(result.device_keys, {});
    assertEquals(result.failures[fake.name].errcode, 'M_UNAVAILABLE');
    assertEquals([snapshots, queries], [2, 0]);
    assertEquals(
      await cachedDeviceKeys(http.app.server, user, [], local.user_id),
      null,
    );
    assertEquals(
      await http.app.server.query(
        'SELECT stale FROM remote_device_users WHERE user_id=?',
        [user],
      ),
      [{ stale: 1 }],
    );
    await acceptDeviceDelta(
      http.app.server,
      deviceDelta({
        user_id: user,
        device_id: 'D',
        stream_id: 6,
        prev_id: [5],
        deleted: true,
      }, config().e2ee),
      config().e2ee,
    );
    // A successful but unanchored fallback must not even be requested.
    const contradicted = await query();
    assertEquals(contradicted.device_keys, {});
    assertEquals(contradicted.failures[fake.name].errcode, 'M_UNAVAILABLE');
    assertEquals([snapshots, queries], [3, 0]);

    available = true;
    snapshotStream = 6;
    includeOld = false;
    const recovered = await query();
    assertEquals(recovered.device_keys, { [user]: {} });
    assertEquals(recovered.failures, {});
    assertEquals([snapshots, queries], [4, 0]);

    // Recreate D on a linked cut, then deliver more pending changes than
    // the device-key limit. A keyless update removes D's old key just as an
    // explicit deletion does, even though the device itself may still exist.
    available = false;
    const db = http.app.server;
    const limits = config().e2ee;
    const small = { ...limits, maxkeys: 1 };
    await acceptDeviceDelta(
      db,
      deviceDelta({
        user_id: user,
        device_id: 'D',
        stream_id: 7,
        prev_id: [6],
        keys: oldKey(),
      }, limits),
      limits,
    );
    assertEquals(
      Object.keys((await cachedDeviceKeys(db, user, [], local.user_id))!),
      ['D'],
    );
    await acceptDeviceDelta(
      db,
      deviceDelta({
        user_id: user,
        device_id: 'D',
        stream_id: 9,
        prev_id: [8],
      }, limits),
      small,
    );
    await acceptDeviceDelta(
      db,
      deviceDelta({
        user_id: user,
        device_id: 'OTHER',
        stream_id: 10,
        prev_id: [7],
      }, limits),
      small,
    );
    const overflow = await query();
    assertEquals(
      overflow.device_keys,
      {},
      'fallback must not return a pending key removal by omission',
    );
    assertEquals(overflow.failures[fake.name].errcode, 'M_UNAVAILABLE');
    assertEquals([snapshots, queries], [5, 0]);

    available = true;
    snapshotStream = 10;
    includeOld = false;
    const complete = await query();
    assertEquals(complete.device_keys, { [user]: {} });
    assertEquals(complete.failures, {});
    assertEquals([snapshots, queries], [6, 0]);
  } finally {
    await demand?.stop();
    await http.close();
    await fake.close();
    setConfigForTests({ federation: previous });
    resetCaCertsForTests();
  }
});

type ClaimHttp = Awaited<ReturnType<typeof startHttp>>;

async function withClaimHttp(run: (http: ClaimHttp) => Promise<void>) {
  const previous = config().federation;
  let http: ClaimHttp | undefined;
  try {
    setConfigForTests({
      federation: { cacerts: ['tests/fixtures/tls/ca.crt'] },
    });
    resetCaCertsForTests();
    http = await startHttp();
    await run(http);
  } finally {
    try {
      await http?.close();
    } finally {
      setConfigForTests({ federation: previous });
      resetCaCertsForTests();
    }
  }
}

Deno.test('failed remote claim fixture setup closes the app and restores federation config', async function cleanFailedClaimSetup() {
  const previous = config().federation;
  const setupError = new Error('fake server setup failed');
  let opened: ClaimHttp | undefined;
  try {
    const error = await assertRejects(() =>
      withClaimHttp(function failFakeServerSetup(http) {
        opened = http;
        assert(theApp() === http.app);
        return Promise.reject(setupError);
      })
    );
    assertEquals(error, setupError);
    assertEquals(
      { federation: config().federation, appClosed: appIsClosed() },
      { federation: previous, appClosed: true },
    );
  } finally {
    if (!appIsClosed()) await opened?.close();
    setConfigForTests({ federation: previous });
    resetCaCertsForTests();
  }

  function appIsClosed() {
    try {
      theApp();
      return false;
    } catch (error) {
      if (error instanceof Error && error.message === 'theApp: no app open') {
        return true;
      }
      throw error;
    }
  }
});

Deno.test('a stale remote key claim waits for the rebuilt device list', function exerciseClaimFixture() {
  return withClaimHttp(claimAfterDeviceRecovery);
});

async function claimAfterDeviceRecovery(http: ClaimHttp) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  let user = '', requester = '', stream = 1, unavailable = false;
  let removed = false;
  const claimed = {
    'signed_curve25519:once': { key: wireKey('once'), signatures: {} },
  };
  function keyAtStream(id = 'D') {
    return {
      user_id: user,
      device_id: id,
      algorithms: [],
      keys: { ['ed25519:' + id]: wireKey('stream-' + stream) },
      signatures: {},
    };
  }
  const fake = await startFakeServer({
    ourKeyDoc: () =>
      Promise.resolve({
        server_name: http.app.tenant.serverName,
        verify_keys: {
          [http.app.tenant.keyId]: { key: http.app.tenant.publicB64 },
        },
      }),
    handlers(req) {
      if (req.path.includes('/user/devices/')) {
        if (unavailable) {
          events.push('snapshot unavailable');
          return Response.json({ errcode: 'M_UNAVAILABLE' }, { status: 503 });
        }
        return (async function sendClaimSnapshot() {
          if (stream !== 1) {
            events.push('snapshot requested');
            entered.resolve();
            await release.promise;
            events.push('snapshot released');
          }
          return Response.json({
            user_id: user,
            stream_id: stream,
            devices: (removed ? ['KEEP'] : ['D', 'KEEP']).map((id) => ({
              device_id: id,
              keys: keyAtStream(id),
            })),
          });
        })();
      }
      if (req.path.endsWith('/user/keys/claim')) {
        return (async function sendClaim() {
          if (removed) {
            events.push('claim returned both keys');
            return Response.json({
              one_time_keys: { [user]: { D: claimed, KEEP: claimed } },
            });
          }
          const keys = await cachedDeviceKeys(
            http.app.server,
            user,
            [],
            requester,
          );
          events.push(keys?.D ? 'claim after rebuild' : 'claim while stale');
          if (keys?.D) {
            const limits = config().e2ee;
            await acceptDeviceDelta(
              http.app.server,
              deviceDelta({
                user_id: user,
                device_id: 'OTHER',
                stream_id: stream + 1,
                prev_id: [stream],
              }, limits),
              limits,
            );
            events.push('linked device update before claim reply');
          }
          return Response.json({ one_time_keys: { [user]: { D: claimed } } });
        })();
      }
      return null;
    },
  });
  let demand: ReturnType<typeof deviceListService> | undefined;
  let pending: Promise<unknown> | undefined;
  try {
    user = '@bob:' + fake.name;
    const local = await http.registerTestUser('stale-claim', 'pw');
    requester = local.user_id;
    const claim = async function claimRemoteKey(
      ids = { D: 'signed_curve25519' } as Record<string, string>,
    ) {
      const response = await http.matrix(
        new Request('http://x/_matrix/client/v3/keys/claim', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + local.access_token },
          body: JSON.stringify({
            one_time_keys: { [user]: ids },
          }),
        }),
      );
      assertEquals(response.status, 200);
      return await response.json();
    };
    await http.app.deviceLists.stop();
    demand = deviceListService(
      http.app.server,
      http.app.tenant,
      http.app.federationEdus,
    );
    http.app.deviceLists.recover = demand.recover;
    await http.app.server.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!stale-claim:local',
        [requester, user],
        false,
        null,
        1,
        [
          http.app.tenant.serverName,
        ],
      )
    );
    await demand.recover(user);
    assert((await cachedDeviceKeys(http.app.server, user, [], requester))?.D);
    stream = 5;
    const limits = config().e2ee;
    await acceptDeviceDelta(
      http.app.server,
      deviceDelta({
        user_id: user,
        device_id: 'D',
        stream_id: stream,
        prev_id: [4],
        keys: keyAtStream(),
      }, limits),
      limits,
    );

    unavailable = true;
    const blocked = await claim();
    assertEquals(events, ['snapshot unavailable']);
    assertEquals(blocked.one_time_keys, {});
    assertEquals(blocked.failures[fake.name].errcode, 'M_UNAVAILABLE');

    unavailable = false;
    const result = claim();
    pending = result;
    await Promise.race([entered.promise, result]);
    assertEquals(events, ['snapshot unavailable', 'snapshot requested']);
    assertEquals(
      await cachedDeviceKeys(http.app.server, user, [], requester),
      null,
    );
    release.resolve();
    assertEquals(await result, {
      one_time_keys: { [user]: { D: claimed } },
      failures: {},
    });
    assertEquals(events, [
      'snapshot unavailable',
      'snapshot requested',
      'snapshot released',
      'claim after rebuild',
      'linked device update before claim reply',
    ]);

    events.length = 0;
    const discovery = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const server = http.app.server, query = server.query;
    let peerReads = 0;
    server.query = async function holdClaimDiscovery(sql, values) {
      if (
        sql.includes('FROM federation_peers WHERE name = ?') &&
        values?.[0] === fake.name && ++peerReads === 2
      ) {
        discovery.resolve();
        await resume.promise;
      }
      return await query.call(this, sql, values);
    };
    const inFlight = claim({
      D: 'signed_curve25519',
      KEEP: 'signed_curve25519',
    });
    pending = inFlight;
    try {
      await Promise.race([discovery.promise, inFlight]);
      assertEquals(peerReads, 2);
      assertEquals(events, []);
      removed = true;
      stream = 9;
      await acceptDeviceDelta(
        server,
        deviceDelta({
          user_id: user,
          device_id: 'D',
          stream_id: stream,
          prev_id: [8],
          deleted: true,
        }, limits),
        limits,
      );
      assertEquals(await cachedDeviceKeys(server, user, [], requester), null);
      resume.resolve();
      assertEquals(await inFlight, {
        one_time_keys: { [user]: { KEEP: claimed } },
        failures: {},
      });
      assertEquals(events, [
        'claim returned both keys',
        'snapshot requested',
        'snapshot released',
      ]);
    } finally {
      resume.resolve();
      await Promise.allSettled([inFlight]);
      server.query = query;
    }
  } finally {
    release.resolve();
    await Promise.allSettled(pending ? [pending] : []);
    await demand?.stop();
    await fake.close();
  }
}

Deno.test('lazy device recovery: membership is dormant; query demand and an EDU gap each fetch once', async () => {
  const previous = config().federation;
  setConfigForTests({ federation: { cacerts: ['tests/fixtures/tls/ca.crt'] } });
  resetCaCertsForTests();
  const http = await startHttp();
  let user = '', snapshots = 0, claims = 0;
  let paused = false, release: (() => void) | undefined;
  let snapshotEntered: (() => void) | undefined;
  let demandOnly: ReturnType<typeof deviceListService> | undefined;
  const key = {
    user_id: '',
    device_id: 'D',
    algorithms: [],
    keys: { 'ed25519:D': wireKey('origin-key') },
    signatures: {},
  };
  const fake = await startFakeServer({
    ourKeyDoc: () =>
      Promise.resolve({
        server_name: http.app.tenant.serverName,
        verify_keys: {
          [http.app.tenant.keyId]: { key: http.app.tenant.publicB64 },
        },
      }),
    handlers: (req) => {
      if (req.path.includes('/user/devices/')) {
        return (async () => {
          snapshots++;
          if (paused) {
            snapshotEntered?.();
            await new Promise<void>((r) => {
              release = r;
            });
          }
          await new Promise((r) => setTimeout(r, 80));
          return Response.json({
            user_id: user,
            stream_id: snapshots === 1 ? 10 : 20,
            devices: [{ device_id: 'D', keys: key }],
          });
        })();
      }
      if (req.path.endsWith('/user/keys/claim')) {
        claims++;
        return Response.json({
          one_time_keys: {
            [user]: {
              D: {
                'signed_curve25519:one': {
                  key: wireKey('once'),
                  signatures: {},
                },
              },
            },
          },
        });
      }
      return null;
    },
  });
  user = '@remote:' + fake.name;
  key.user_id = user;
  try {
    const a = await http.registerTestUser('lazy-cache', 'pw');
    http.app.deviceLists.start();
    const relationship = (members: string[], pos: number) =>
      http.app.server.tx((tx) =>
        reconcileDeviceRoom(tx, '!lazy:local', members, false, null, pos, [
          http.app.tenant.serverName,
        ])
      );
    await relationship([a.user_id, user], 1);
    await new Promise((r) => setTimeout(r, 1200));
    assertEquals(snapshots, 0, 'membership alone must not dial a remote user');
    assertEquals(
      (await http.app.server.query(
        'SELECT stale FROM remote_device_users WHERE user_id=?',
        [user],
      ))[0].stale,
      1,
    );
    const query = async () => {
      const r = await http.matrix(
        new Request('http://x/_matrix/client/v3/keys/query', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + a.access_token },
          body: JSON.stringify({ device_keys: { [user]: [] } }),
        }),
      );
      assertEquals(r.status, 200);
      assertEquals((await r.json()).device_keys[user].D.keys, key.keys);
    };
    await Promise.all([query(), query(), query()]);
    assertEquals(
      snapshots,
      1,
      'concurrent explicit key demand is single-flight',
    );
    const call = fedCaller(http.matrix, await remoteServer(fake.name));
    const response = await call('PUT', '/_matrix/federation/v1/send/lazy-gap', {
      origin: fake.name,
      origin_server_ts: Date.now(),
      pdus: [],
      edus: [{
        edu_type: 'm.device_list_update',
        content: {
          user_id: user,
          device_id: 'D',
          stream_id: 20,
          prev_id: [999],
          keys: key,
        },
      }],
    });
    assertEquals(response.status, 200);
    const until = Date.now() + 5000;
    while (
      await cachedDeviceKeys(http.app.server, user, [], a.user_id) === null
    ) {
      assert(Date.now() < until, 'EDU gap did not trigger recovery');
      await new Promise((r) => setTimeout(r, 20));
    }
    assertEquals(snapshots, 2);
    await query();
    assertEquals(snapshots, 2);
    await relationship([a.user_id], 2);
    await relationship([a.user_id, user], 3);
    await new Promise((r) => setTimeout(r, 1100));
    assertEquals(snapshots, 2, 'rejoin remains dormant until fresh demand');
    // The cancellation case needs one subscriber. A periodic recovery worker
    // is legitimately independent of the client and must not join this flight.
    await http.app.deviceLists.stop();
    demandOnly = deviceListService(
      http.app.server,
      http.app.tenant,
      http.app.federationEdus,
    );
    http.app.deviceLists.recover = demandOnly.recover;
    const timedQuery = (timeout: number) =>
      http.matrix(
        new Request('http://x/_matrix/client/v3/keys/query', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + a.access_token },
          body: JSON.stringify({
            timeout,
            device_keys: { [user]: [], [a.user_id]: [] },
          }),
        }),
      );
    // An already-expired budget need not initiate a network request.
    const expired = await timedQuery(0);
    assertEquals(expired.status, 200);
    const expiredBody = await expired.json();
    assert(expiredBody.failures[fake.name]);
    assertEquals(expiredBody.device_keys[a.user_id], {});
    assertEquals(snapshots, 2);

    // Exercise cancellation of an actual in-flight snapshot independently of
    // how much of the 200ms budget admission/storage/scheduling consumes.
    // Control only the existing client deadline callback, not transport timers.
    const originalTimeout = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => snapshotEntered = resolve);
    let watchdog: ReturnType<typeof originalTimeout> | undefined;
    const deadlock = new Promise<never>((_, reject) => {
      watchdog = originalTimeout(
        () => reject(new Error('device snapshot deadline did not settle')),
        30000,
      );
    });
    globalThis.setTimeout = ((
      callback: Parameters<typeof originalTimeout>[0],
      delay?: number,
      ...args: unknown[]
    ) => {
      if (new Error().stack?.includes('/api/engine/client/e2ee.ts:')) {
        assertEquals(delay, 200);
        assertEquals(expire, undefined, 'one client deadline owner');
        expire = () => Reflect.apply(callback, globalThis, args);
        return originalTimeout(() => {}, delay);
      }
      return Reflect.apply(originalTimeout, globalThis, [
        callback,
        delay,
        ...args,
      ]);
    }) as typeof originalTimeout;
    paused = true;
    const pending = timedQuery(200);
    try {
      await Promise.race([entered, deadlock]);
      assertEquals(snapshots, 3);
      assert(expire, 'client deadline must be armed before remote initiation');
      expire();
      const timed = await Promise.race([pending, deadlock]);
      assertEquals(timed.status, 200);
      const timedBody = await timed.json();
      assert(timedBody.failures[fake.name]);
      assertEquals(timedBody.device_keys[a.user_id], {});
      assertEquals(snapshots, 3);
    } finally {
      globalThis.setTimeout = originalTimeout;
      clearTimeout(watchdog);
      expire?.();
      release?.();
      await pending;
    }
    paused = false;
    release!();
    await new Promise((r) => setTimeout(r, 150));
    assertEquals(
      await cachedDeviceKeys(http.app.server, user, [], a.user_id),
      null,
      'late snapshot cannot publish after cancellation',
    );
    assertEquals(
      (await http.app.server.query(
        'SELECT failures FROM remote_device_users WHERE user_id=?',
        [user],
      ))[0].failures,
      0,
      'caller cancellation must not back off the origin',
    );
    const claim = await http.matrix(
      new Request('http://x/_matrix/client/v3/keys/claim', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + a.access_token },
        body: JSON.stringify({
          one_time_keys: { [user]: { D: 'signed_curve25519' } },
        }),
      }),
    );
    assertEquals(claim.status, 200);
    assertEquals((await claim.json()).one_time_keys[user].D, {
      'signed_curve25519:one': { key: wireKey('once'), signatures: {} },
    });
    assertEquals(snapshots, 4);
    assertEquals(claims, 1, 'consuming claim remains one-shot');
  } finally {
    release?.();
    await demandOnly?.stop();
    await http.close();
    await fake.close();
    setConfigForTests({ federation: previous });
    resetCaCertsForTests();
  }
});

suite.test('single-flight signed snapshot reaches C-S query; malformed and oversized recovery stays stale with durable retry', async () => {
  const a = await suite.registerTestUser('cache-query', 'pw');
  const previous = config().federation;
  setConfigForTests({ federation: { cacerts: ['tests/fixtures/tls/ca.crt'] } });
  resetCaCertsForTests();
  let user = '', mode = 'bad', snapshots = 0, queries = 0;
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  const key = (id: string) => ({
    user_id: user,
    device_id: id,
    algorithms: [],
    keys: { ['ed25519:' + id]: wireKey('origin-' + id) },
    signatures: {},
  });
  const fake = await startFakeServer({
    ourKeyDoc: () =>
      Promise.resolve({
        server_name: theApp().tenant.serverName,
        verify_keys: {
          [theApp().tenant.keyId]: { key: theApp().tenant.publicB64 },
        },
      }),
    handlers: (req) => {
      if (req.path.includes('/user/devices/')) {
        assert(req.verified);
        snapshots++;
        if (mode === 'bad') {
          return Response.json({
            user_id: user,
            stream_id: 1,
            devices: 'broken',
          });
        }
        if (mode === 'oversize') {
          return Response.json({
            user_id: user,
            stream_id: 1,
            devices: Array.from(
              { length: config().e2ee.maxkeys + 1 },
              (_, i) => ({ device_id: String(i) }),
            ),
          });
        }
        const response = {
          user_id: user,
          // The healthy retry serves a fresh cut, not the old race snapshot.
          stream_id: mode === 'covered'
            ? 50
            : mode === 'good'
            ? 80
            : mode === 'first-fresh'
            ? 20
            : mode === 'second-fresh'
            ? 60
            : 10,
          devices: (mode.endsWith('-fresh') ? ['D', 'NEW'] : ['D']).map(
            (id) => ({ device_id: id, keys: key(id) }),
          ),
        };
        if (mode === 'race' || mode === 'covered') {
          return (async () => {
            await new Promise<void>((r) => {
              release = r;
              entered!();
            });
            return Response.json(response);
          })();
        }
        return Response.json(response);
      }
      if (req.path.endsWith('/user/keys/query')) {
        queries++;
        return Response.json({
          device_keys: { [user]: { FALLBACK: key('FALLBACK') } },
        });
      }
      return null;
    },
  });
  user = '@bob:' + fake.name;
  const call = fedCaller(suite.matrix, await remoteServer(fake.name));
  const send = async (
    stream: number,
    prev: number[],
    id = 'D',
    subject = user,
  ) => {
    const r = await call(
      'PUT',
      '/_matrix/federation/v1/send/cache-' + stream + '-' + id,
      {
        origin: fake.name,
        origin_server_ts: Date.now(),
        pdus: [],
        edus: [{
          edu_type: 'm.device_list_update',
          content: {
            user_id: subject,
            device_id: id,
            stream_id: stream,
            prev_id: prev,
            keys: key(id),
          },
        }],
      },
    );
    assertEquals(r.status, 200);
  };
  const query = async () => {
    const r = await suite.matrix(
      new Request('http://x/_matrix/client/v3/keys/query', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + a.access_token },
        body: JSON.stringify({ device_keys: { [user]: [] } }),
      }),
    );
    assertEquals(r.status, 200);
    return (await r.json()).device_keys[user];
  };
  try {
    // Unshared updates never allocate unsolicited remote-user state.
    await send(1, []);
    assertEquals(
      await theApp().server.query(
        'SELECT user_id FROM remote_device_users WHERE user_id=?',
        [user],
      ),
      [],
    );
    await theApp().server.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!query-cache:local',
        [a.user_id, user],
        false,
        null,
        1,
        [theApp().tenant.serverName],
      )
    );
    await send(2, []);
    await Promise.all([
      theApp().deviceLists.recover(user),
      theApp().deviceLists.recover(user),
    ]);
    assertEquals(snapshots, 1);
    assertEquals(
      await cachedDeviceKeys(theApp().server, user, [], a.user_id),
      null,
    );
    const retry = (await theApp().server.query(
      'SELECT failures,retry_at FROM remote_device_users WHERE user_id=?',
      [user],
    ))[0];
    assertEquals(retry.failures, 1);
    assert(Number(retry.retry_at) > Date.now());
    assertEquals(await query(), undefined);
    assertEquals(queries, 0);
    mode = 'oversize';
    await theApp().deviceLists.recover(user);
    assertEquals(
      await cachedDeviceKeys(theApp().server, user, [], a.user_id),
      null,
    );
    mode = 'race';
    const ready = new Promise<void>((r) => {
      entered = r;
    });
    const recovery = theApp().deviceLists.recover(user);
    await ready;
    await send(20, [10], 'NEW');
    release!();
    await recovery;
    assertEquals(
      await cachedDeviceKeys(theApp().server, user, [], a.user_id),
      null,
    );
    mode = 'first-fresh';
    const cached = await query();
    assertEquals(Object.keys(cached).sort(), ['D', 'NEW']);
    assertEquals(cached.NEW.keys, { 'ed25519:NEW': wireKey('origin-NEW') });
    assertEquals(
      queries,
      0,
      'complete cache must serve the C-S consumer without a query dial',
    );
    await send(30, [999]);
    mode = 'covered';
    const coveredReady = new Promise<void>((r) => {
      entered = r;
    });
    const coveredRecovery = theApp().deviceLists.recover(user);
    await coveredReady;
    await send(40, [30], 'OLD');
    await send(50, [40], 'D');
    await send(60, [50], 'NEW');
    release!();
    await coveredRecovery;
    assertEquals(
      await cachedDeviceKeys(theApp().server, user, [], a.user_id),
      null,
    );
    mode = 'second-fresh';
    assertEquals(Object.keys(await query()).sort(), ['D', 'NEW']);
    assertEquals(
      queries,
      0,
      'covered updates must not force an origin-query fallback',
    );
    // A missing predecessor durably invalidates and periodic recovery resumes it.
    await send(70, [999]);
    mode = 'good';
    await theApp().server.execute(
      'UPDATE remote_device_users SET retry_at=0 WHERE user_id=?',
      [user],
    );
    theApp().deviceLists.start();
    const deadline = Date.now() + 5000;
    while (
      await cachedDeviceKeys(theApp().server, user, [], a.user_id) === null
    ) {
      assert(Date.now() < deadline, 'durable stale retry did not recover');
      await new Promise((r) => setTimeout(r, 20));
    }
    assertEquals(Object.keys(await query()), ['D']);
    assertEquals(queries, 0);
    await theApp().server.tx((tx) =>
      reconcileDeviceRoom(
        tx,
        '!query-cache:local',
        [a.user_id],
        false,
        null,
        2,
        [theApp().tenant.serverName],
      )
    );
    assertEquals(Object.keys(await query()), ['FALLBACK']);
    assertEquals(
      queries,
      1,
      'an untracked user queries the origin, never their dormant cache',
    );
  } finally {
    release?.();
    await theApp().deviceLists.stop();
    await fake.close();
    setConfigForTests({ federation: previous });
    resetCaCertsForTests();
  }
});
