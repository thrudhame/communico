import { assert, assertEquals, assertRejects } from '@std/assert';
import { createBackup } from '#engine/backup/bundle.ts';
import { assertRestoreReport } from '#engine/backup/report.ts';
import { restoreBackup } from '#engine/backup/restore.ts';
import { loadedConfig } from '#engine/config.ts';
import {
  AccountSnapshots,
  exportAccountAuth,
  exportSessionAuthority,
} from '#engine/facade/accounts.ts';
import {
  authorityPublication,
  stableAuthorityEpoch,
} from '#engine/facade/authority-publication.ts';
import { Journal } from '#engine/facade/journal.ts';
import { OwnerControls } from '#engine/facade/ownership.ts';
import {
  EMPTY_CUT,
  LINK_SUPPORTED,
  streamOf,
} from '#engine/facade/protocol.ts';
import { ReplicaReadiness } from '#engine/facade/readiness.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { Conn } from '#engine/store/db.ts';
import { StoreError, Turso } from '#engine/store/ffi.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import {
  consumeRefreshToken,
  hashToken,
  issueToken,
  lookupToken,
  revokeAllTokens,
  revokeToken,
} from '#engine/tenant/auth.ts';
import { bindRoamingAuthority, openTenant } from '#engine/tenant/index.ts';
import { captureDeviceOperations } from '#engine/tenant/device-source.ts';
import { captureSessionAuthority } from '#engine/tenant/session-authority.ts';
import { withholdRestoredRoamingAccess } from '#engine/tenant/roaming-access.ts';
import { hashPassword, loginUser } from '#engine/tenant/users.ts';
import { fixture } from './support/facade-device-link-fixture.ts';
import {
  other,
  password,
  type RoamingHttp,
  sides,
  withRoamingHttp,
} from './support/roaming-http.ts';

function bearer(reply: Awaited<ReturnType<RoamingHttp['login']>>): string {
  assertEquals(reply.status, 200, JSON.stringify(reply.body));
  const token = reply.body.access_token;
  assert(typeof token === 'string');
  return token;
}

Deno.test('account authority round trip retains sessions issued on a reused home device', async function reusedDeviceAuthority() {
  await withRoamingHttp(async function exchangeAuthority(f) {
    const { hp, fp, hj, fj, node, pairing } = f.pair;
    const owners = new OwnerControls(
      f.edge.server,
      await f.edge.store.tenant(f.edge.tenant.serverName),
      fp,
      node,
    );
    const forward = new AccountSnapshots(
      f.edge.store,
      f.edge.tenant,
      fp,
      owners,
    );
    const reverse = new AccountSnapshots(f.home.store, f.home.tenant, hp);
    const peer = await f.pair.connect();
    await peer.hello();
    let after = EMPTY_CUT;
    async function sendAccountSnapshot() {
      const cut = await exportAccountAuth(
        f.home.store,
        f.home.tenant,
        hp,
        pairing,
        'alice',
        true,
      );
      const page = await hj.page(node.node, 'out', cut, after.sequence, {
        maxItems: 100,
        maxBytes: 100000,
      });
      await peer.push(cut, page.records, after);
      assert(await forward.apply(fj, cut));
      after = (await fj.heads('home', 'in', cut)).applied;
      assertEquals(after.hash, cut.hash);
    }
    async function pullRecovery() {
      const cut = await exportSessionAuthority(
        f.edge.store,
        f.edge.tenant,
        fp,
        owners,
        node,
        'alice',
      );
      const authority = (cut.payload as {
        body: {
          authority: Awaited<ReturnType<typeof captureSessionAuthority>>;
        };
      }).body.authority;
      assert(authority.sessions.length > 0);
      assert(authority.facts.every((fact) => fact.node === node.node));
      assert(authority.sessions.every((session) => session.node === node.node));
      const previous = (await hj.heads(node.node, 'in', cut)).applied;
      const page = await peer.pull(cut, previous.sequence);
      assertEquals(page.records.map(({ hash }) => hash), [cut.hash]);
      await hj.receive(node.node, page.records);
      assert(await reverse.applyFromFacade(hj, pairing, cut));
      assertEquals(
        (await hj.heads(node.node, 'in', cut)).applied.hash,
        cut.hash,
      );
      return authority;
    }
    const device = 'home-owned';
    const original = await pendingLogin(f, 'home', device);
    await f.transfer('home');
    bearer(await original.reply);
    await sendAccountSnapshot();
    const next = await pendingLogin(f, 'edge', device, true);
    await f.receive('edge'); // Leave the roaming projection unapplied.
    const authority = await pullRecovery();
    assertEquals(authority.sessions.map(({ refresh }) => refresh).sort(), [
      false,
      true,
    ]);
    await sendAccountSnapshot();
    await f.apply('edge');
    await f.ack('edge');
    const issued = await next.reply;
    const refreshToken = issued.body.refresh_token;
    assert(typeof refreshToken === 'string');
    assertEquals(
      (await f.call('home', 'account/whoami', bearer(issued))).status,
      200,
    );
    const rejected = await f.call('home', 'refresh', undefined, {
      refresh_token: refreshToken,
    });
    assertEquals([rejected.status, rejected.body.errcode], [
      503,
      'M_UNAVAILABLE',
    ]);
    assertEquals('access_token' in rejected.body, false);

    const staged = f.waitForStage('edge');
    const rotation = f.call('edge', 'refresh', undefined, {
      refresh_token: refreshToken,
    });
    await Promise.race([
      staged,
      rotation.then(function rotationRepliedEarly(reply) {
        throw new Error(`refresh replied before staging: ${reply.status}`);
      }),
    ]);
    await f.transfer('edge');
    const rotated = bearer(await rotation);
    const rotatedDigest = await hashToken(rotated);
    const chains = (await pullRecovery()).sessions.filter(({ refresh }) =>
      refresh
    );
    assert(
      chains.some(({ accessHash, revision }) =>
        accessHash === rotatedDigest && revision === 2
      ),
    );
    await sendAccountSnapshot();

    assertEquals((await f.call('edge', 'logout', rotated, {})).status, 200);
    assertEquals((await f.call('home', 'account/whoami', rotated)).status, 200);
    await pullRecovery();
    assertEquals((await f.call('home', 'account/whoami', rotated)).status, 401);
    await sendAccountSnapshot();
  });
});

Deno.test('legacy device export skips a usable roaming replica and retains the local baseline', async () => {
  await withRoamingHttp(async (f) => {
    const home = await pendingLogin(f, 'home', 'HOME');
    await f.transfer('home');
    bearer(await home.reply);
    const edge = await pendingLogin(f, 'edge', 'EDGE');
    await f.transfer('edge');
    bearer(await edge.reply);
    const db = await f.edge.store.tenant(f.edge.tenant.serverName);
    assertEquals(
      (await db.query('SELECT device_id FROM devices ORDER BY device_id'))
        .map((row) => row.device_id),
      ['EDGE', 'HOME'],
    );
    const operations = await db.tx((conn) =>
      captureDeviceOperations(conn, 'alice')
    );
    assertEquals(operations.map(({ deviceId }) => deviceId), ['EDGE']);
  }, true);
});

function bindImportedFixture(
  f: Pick<Awaited<ReturnType<typeof fixture>>, 'et' | 'ej'>,
  edge: RoamingCuts,
) {
  const readiness = new ReplicaReadiness({
    canDeliver: () => false,
    onDeliveryLoss: () => () => {},
  });
  bindRoamingAuthority(
    f.et,
    edge.admission({
      journal: f.ej,
      readiness,
      status: () => 'disconnected',
      wake: () => {},
    }),
  );
}

async function pendingLogin(
  f: RoamingHttp,
  side: typeof sides[number],
  device: string,
  refresh = false,
) {
  let replied = false;
  const staged = f.waitForStage(side);
  const reply = f.login(side, device, refresh).then((result) => {
    replied = true;
    return result;
  });
  await Promise.race([
    staged,
    reply.then((result) => {
      throw new Error(
        `login replied before staging: ${result.status} ${
          JSON.stringify(result.body)
        }`,
      );
    }),
  ]);
  return {
    reply,
    unreleased: () =>
      assert(!replied, 'login replied before exact peer apply ACK'),
  };
}

for (const issuer of sides) {
  const peer = other(issuer);
  for (const used of [true, false]) {
    Deno.test(`roaming HTTP: ${issuer} refresh after lost ACK preserves ${used ? 'used' : 'unused'} candidate semantics`, async () => {
      await withRoamingHttp(async (f) => {
        const pairTokens = (
          reply: Awaited<ReturnType<RoamingHttp['login']>>,
        ) => {
          const access = bearer(reply);
          const refresh = reply.body.refresh_token;
          assert(typeof refresh === 'string');
          return { access, refresh };
        };
        const refresh = (token: string, side = issuer) =>
          f.call(side, 'refresh', undefined, { refresh_token: token });
        const pendingRefresh = async (token: string, replaces = false) => {
          const staged = f.waitForStage(issuer);
          const replacement = replaces ? f.waitForStage(issuer, 2) : null;
          const reply = refresh(token);
          await Promise.race([
            staged,
            reply.then((result) => {
              throw new Error(
                `refresh replied before staging: ${result.status}`,
              );
            }),
          ]);
          return {
            reply,
            async waitForReplacement() {
              assert(replacement);
              await Promise.race([
                replacement,
                reply.then((result) => {
                  throw new Error(
                    `refresh replied before replacement: ${result.status}`,
                  );
                }),
              ]);
            },
          };
        };
        const login = await pendingLogin(f, issuer, 'refresh', true);
        await f.transfer(issuer);
        const original = pairTokens(await login.reply);
        const invalid = async (token: string, side = issuer) => {
          const reply = await refresh(token, side);
          assertEquals(reply.status, 401, JSON.stringify(reply.body));
          assertEquals(reply.body.errcode, 'M_UNKNOWN_TOKEN');
          assertEquals('access_token' in reply.body, false);
        };
        await invalid(original.refresh, peer);

        const rotate = await pendingRefresh(original.refresh);
        await f.transfer(issuer);
        const candidate = pairTokens(await rotate.reply);
        await invalid(candidate.refresh, peer);
        if (used) {
          // The reverse first-use fact is durable locally, but has not been
          // delivered to the issuer when the seal reaches the peer.
          assertEquals(
            (await f.call(peer, 'account/whoami', candidate.access)).status,
            200,
          );
        }

        const lost = await pendingRefresh(original.refresh);
        await f.receive(issuer);
        await f.apply(issuer);
        await f.disconnect(); // Lose the ACK, not the durable peer decision.
        const unknown = await lost.reply;
        assertEquals(unknown.status, 503);
        assertEquals(unknown.body.errcode, 'M_UNAVAILABLE');
        assertEquals('access_token' in unknown.body, false);
        assertEquals(
          (await f.call(peer, 'account/whoami', candidate.access)).status,
          used ? 200 : 401,
        );

        await f.reconnect();
        await f.transfer(issuer); // Replay the applied cut and its exact result.
        const retry = await pendingRefresh(original.refresh, !used);
        await f.transfer(issuer);
        if (used) {
          const result = await retry.reply;
          assertEquals(result.status, 401, JSON.stringify(result.body));
          assertEquals(result.body.errcode, 'M_UNKNOWN_TOKEN');
          await invalid(original.refresh);
          await f.transfer(peer);
          assertEquals(
            (await f.call(issuer, 'account/whoami', candidate.access)).status,
            200,
          );
        } else {
          await retry.waitForReplacement();
          await f.transfer(issuer);
          const replacement = pairTokens(await retry.reply);
          assert(replacement.access !== candidate.access);
          await f.transfer(issuer);
          await invalid(candidate.refresh);
          assertEquals(
            (await f.call(peer, 'account/whoami', candidate.access)).status,
            401,
          );
          assertEquals(
            (await f.call(peer, 'account/whoami', replacement.access)).status,
            200,
          );
          await f.transfer(peer);
          await invalid(original.refresh);
        }
      });
    });
  }

  Deno.test(`roaming HTTP: ${issuer} waits for peer apply and ACK, then supports offline issuance`, async () => {
    await withRoamingHttp(async (f) => {
      const connected = await pendingLogin(f, issuer, 'shared');
      await f.receive(issuer);
      connected.unreleased();
      await f.apply(issuer);
      // Perform another real HTTP round trip while the return leg is held.
      assertEquals(
        (await f.call(peer, 'account/whoami', 'unknown')).status,
        401,
      );
      connected.unreleased();
      await f.ack(issuer);
      const access = bearer(await connected.reply);
      assertEquals(await f.call(peer, 'account/whoami', access), {
        status: 200,
        body: { user_id: '@alice:logical.test', device_id: 'shared' },
      });
      assertEquals(
        (await f.login(peer, 'foreign', false, '@alice:foreign.test')).status,
        403,
      );

      await f.disconnect();
      const offline = bearer(await f.login(issuer, 'offline'));
      assertEquals(
        (await f.call(issuer, 'account/whoami', offline)).status,
        200,
      );
      assertEquals((await f.call(peer, 'account/whoami', offline)).status, 401);
      assertEquals((await f.call(peer, 'account/whoami', access)).status, 200);
      await f.reconnect();
      await f.transfer(issuer);
      assertEquals((await f.call(peer, 'account/whoami', offline)).status, 200);

      const reused = await pendingLogin(f, peer, 'shared');
      await f.transfer(peer);
      const moved = bearer(await reused.reply);
      assertEquals(
        (await f.call(issuer, 'account/whoami', moved)).body.device_id,
        'shared',
      );

      const held = await pendingLogin(f, issuer, 'standby');
      await f.receive(issuer);
      f.fence();
      const unavailable = await held.reply;
      assertEquals(unavailable.status, 503);
      assertEquals(unavailable.body.errcode, 'M_UNAVAILABLE');
      assertEquals('access_token' in unavailable.body, false);
    });
  });

  Deno.test(`roaming HTTP: ${issuer} logout, logout-all and password UIA converge across stale windows`, async () => {
    await withRoamingHttp(async (f) => {
      const login = async (device: string) => {
        const p = await pendingLogin(f, issuer, device);
        await f.transfer(issuer);
        return bearer(await p.reply);
      };
      const one = await login('logout');
      const all = await login('logout-all');
      await f.disconnect();
      for (
        const [route, token] of [['logout', one], ['logout/all', all]] as const
      ) {
        assertEquals((await f.call(issuer, route, token, {})).status, 200);
        assertEquals(
          (await f.call(issuer, 'account/whoami', token)).status,
          401,
        );
        assertEquals((await f.call(peer, 'account/whoami', token)).status, 200);
      }
      await f.reconnect();
      await f.transfer(issuer);
      for (const token of [one, all]) {
        assertEquals((await f.call(peer, 'account/whoami', token)).status, 401);
      }
      const active = await login('deactivate');
      await f.disconnect();
      const challenge = await f.call(issuer, 'account/deactivate', active, {});
      assertEquals(challenge.status, 401);
      assert(typeof challenge.body.session === 'string');
      const authenticated = await f.call(issuer, 'account/deactivate', active, {
        auth: {
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user: 'alice' },
          password,
          session: challenge.body.session,
        },
      });
      assertEquals(
        authenticated.status,
        200,
        JSON.stringify(authenticated.body),
      );
      assertEquals(
        (await f.call(issuer, 'account/whoami', active)).status,
        401,
      );
      assertEquals((await f.call(peer, 'account/whoami', active)).status, 200);
      await f.reconnect();
      await f.transfer(issuer);
      await f.transfer(issuer);
      assertEquals((await f.call(peer, 'account/whoami', active)).status, 401);
      assertEquals((await f.login(peer, 'deactivated')).status, 403);
    });
  });
}

Deno.test('an exact apply receipt cannot release a session refused by the peer', async () => {
  const f = await fixture();
  const wait = new ReplicaReadiness({
    canDeliver: () => true,
    onDeliveryLoss: () => () => {},
  });
  try {
    const pairing = f.bundle.id;
    const selection = { pairing, selected: new Set(['alice']) };
    const home = new RoamingCuts(f.home, f.ht, f.hp, undefined, selection);
    const edge = new RoamingCuts(f.edge, f.et, f.fp, f.node, selection);
    const revision = (await f.fp.active()).body.revision;
    const stream = `roaming:v2:${revision}:@alice:logical.test`;
    const limits = { maxItems: 100, maxBytes: 100000 };
    const forward = { source: 'home', incarnation: pairing, stream };
    const reverse = {
      source: f.node.node,
      incarnation: f.node.incarnation,
      stream,
    };
    await edge.pin(pairing, 'alice');
    await edge.publish(pairing);
    await f.hj.receive(
      f.node.node,
      (await f.ej.page(
        'home',
        'out',
        reverse,
        0,
        limits,
      )).records,
    );
    assert(await home.apply(f.hj, reverse, pairing));
    const staged = Promise.withResolvers<void>();
    const issuer = await openTenant(f.home, 'logical.test', {
      roaming: home.admission({
        journal: f.hj,
        readiness: wait,
        status: () => 'connected',
        wake: function signalStaged() {
          staged.resolve();
        },
      }),
    });
    const reply = issueToken(issuer, 'alice', 'RACE').then(
      (token) => ({ token }),
      (error: unknown) => ({ error }),
    );
    await Promise.race([staged.promise, reply]);
    await revokeAllTokens(f.et, 'alice');
    await home.publish(pairing);
    const page = await f.hj.page(f.node.node, 'out', forward, 0, limits);
    assertEquals(page.records.length, 1);
    await f.ej.receive('home', page.records);
    assert(await edge.apply(f.ej, forward, pairing));
    const ack = await f.ej.acknowledgement('home', forward, EMPTY_CUT, limits);
    await f.hj.ack(
      f.node.node,
      forward,
      ack.received,
      ack.applied,
      ack.results,
    );
    wait.applied(pairing, stream);
    const outcome = await reply;
    if ('token' in outcome) {
      assertEquals(
        (await lookupToken(issuer, outcome.token))?.device_id,
        'RACE',
      );
      assertEquals(
        (await assertRejects(
          () => lookupToken(f.et, outcome.token),
          MatrixError,
        )).status,
        401,
      );
    }
    assert('error' in outcome && outcome.error instanceof MatrixError);
    assertEquals(outcome.error.status, 401);
  } finally {
    wait.close();
    await f.close();
  }
});

Deno.test('applied roaming bootstrap authenticates the same access digest on the other ingress', async function roamingAuthorityCommit() {
  const f = await fixture();
  try {
    // An existing owner-pinned device and access session at the bootstrap cut.
    const token = await issueToken(f.ht, 'alice', 'LAN');
    const id = f.bundle.id;
    const selected = { pairing: id, selected: new Set(['alice']) };
    const home = new RoamingCuts(f.home, f.ht, f.hp, undefined, selected);
    const edge = new RoamingCuts(f.edge, f.et, f.fp, f.node, selected);
    const revision = (await f.fp.active()).body.revision;
    const outbound = {
      source: 'home',
      incarnation: id,
      stream: `roaming:v2:${revision}:@alice:logical.test`,
    };
    const local = authorityPublication(await f.home.server());
    const localEpoch = local.epoch;
    assertEquals(await home.pin(id, 'alice'), 1);
    assertEquals(stableAuthorityEpoch(local), localEpoch + 1);
    assertEquals(await home.pin(id, 'alice'), 1);
    assertEquals(stableAuthorityEpoch(local), localEpoch + 1);
    assert(await home.publish(id));
    const { records } = await f.hj.page('edge_a', 'out', outbound, 0, {
      maxItems: 100,
      maxBytes: 100000,
    });
    assertEquals(records.length, 1);
    await f.ej.receive('home', records);
    const remote = authorityPublication(await f.edge.server());
    const remoteEpoch = remote.epoch;
    const commit = Turso.prototype.commit;
    const observed: (number | undefined)[] = [];
    Turso.prototype.commit = async function observeAuthorityAtNativeCommit(
      connection,
    ) {
      if (stableAuthorityEpoch(remote) === undefined) {
        observed.push(stableAuthorityEpoch(remote));
        await commit.call(this, connection);
        observed.push(stableAuthorityEpoch(remote));
      } else {
        await commit.call(this, connection);
      }
    };
    try {
      assert(await edge.apply(f.ej, outbound, id));
    } finally {
      Turso.prototype.commit = commit;
    }
    assertEquals(observed, [undefined, undefined]);
    assertEquals(stableAuthorityEpoch(remote), remoteEpoch + 1);
    assertEquals(await edge.apply(f.ej, outbound, id), false);
    assertEquals(stableAuthorityEpoch(remote), remoteEpoch + 1);
    assertEquals((await lookupToken(f.ht, token))?.device_id, 'LAN');
    assertEquals(await lookupToken(f.et, token), null);
    bindImportedFixture(f, edge);
    const peer = await lookupToken(f.et, token);
    assertEquals(peer?.user_id, '@alice:logical.test');
    assertEquals(peer?.device_id, 'LAN');
    assertEquals(stableAuthorityEpoch(remote), remoteEpoch + 2);
    assertEquals(await lookupToken(f.et, token), peer);
    assertEquals(stableAuthorityEpoch(remote), remoteEpoch + 2);
  } finally {
    await f.close();
  }
});

Deno.test('roaming pressure requires first use but not an already recorded use', async function roamingFirstUsePressure() {
  await withRoamingHttp(async function checkFirstUse(f) {
    const login = await pendingLogin(f, 'home', 'PRESSURE');
    await f.transfer('home');
    const token = bearer(await login.reply);
    const execute = Conn.prototype.execute;
    const statements: string[] = [];
    const now = Date.now;
    const observed = now() + 1000;
    const pressure = new StoragePressureError();
    Date.now = () => observed;
    function refuseUse(
      this: Conn,
      sql: string,
      values?: Parameters<Conn['execute']>[1],
    ) {
      if (sql.startsWith('INSERT INTO roaming_access_marks')) {
        statements.push(String(values?.at(-1)));
        return Promise.reject(pressure);
      }
      return execute.call(this, sql, values);
    }
    Conn.prototype.execute = refuseUse;
    try {
      assertEquals(
        await assertRejects(
          () => lookupToken(f.edge.tenant, token),
          StoragePressureError,
        ),
        pressure,
      );
      assertEquals(statements, ['use']);
      Conn.prototype.execute = execute;
      assertEquals(
        (await lookupToken(f.edge.tenant, token))?.device_id,
        'PRESSURE',
      );
      const advanced = observed + 1;
      Date.now = () => advanced;
      Conn.prototype.execute = function refuseOptionalClock(sql, values) {
        if (String(values?.[0]).startsWith('account_auth_checked:')) {
          statements.push('clock');
          return Promise.reject(pressure);
        }
        return refuseUse.call(this, sql, values);
      };
      assertEquals(
        (await lookupToken(f.edge.tenant, token))?.device_id,
        'PRESSURE',
      );
      assertEquals(statements, ['use', 'clock']);
    } finally {
      Date.now = now;
      Conn.prototype.execute = execute;
    }
  });
});

Deno.test('roaming pressure wakes only for capture in the successful attempt', async function roamingCaptureRetry() {
  const f = await fixture();
  try {
    const id = f.bundle.id;
    const selection = { pairing: id, selected: new Set(['alice']) };
    const home = new RoamingCuts(f.home, f.ht, f.hp, undefined, selection);
    const edge = new RoamingCuts(f.edge, f.et, f.fp, f.node, selection);
    const rev = (await f.fp.active()).body.revision;
    const stream = {
      source: 'edge_a',
      incarnation: f.node.incarnation,
      stream: `roaming:v2:${rev}:@alice:logical.test`,
    };
    await edge.pin(id, 'alice');
    await edge.publish(id);
    await f.hj.receive(
      'edge_a',
      (await f.ej.page('home', 'out', stream, 0, {
        maxItems: 10,
        maxBytes: 100000,
      })).records,
    );
    assert(await home.apply(f.hj, stream, id));
    const readiness = new ReplicaReadiness({
      canDeliver: () => false,
      onDeliveryLoss: () => () => {},
    });
    const events: string[] = [];
    const issuer = await openTenant(f.home, 'logical.test', {
      roaming: home.admission({
        journal: f.hj,
        readiness,
        status: () => 'disconnected',
        wake: function captureWake() {
          events.push('tenant wake');
        },
      }),
    });
    const db = await f.home.tenant('logical.test');
    const queryCuts = () =>
      db.query(
        "SELECT sequence FROM roaming_access_cuts WHERE source='home' ORDER BY sequence",
      );
    const commit = Turso.prototype.commit;
    let rejectCommit = false;
    Turso.prototype.commit = async function retryCapture(handle) {
      if (rejectCommit) {
        rejectCommit = false;
        events.push('rolled back');
        throw new StoreError(517, 'snapshot conflict', 'BusySnapshot');
      }
      await commit.call(this, handle);
    };
    try {
      let attempts = 0;
      await issuer.tx(async function stageThenRetry(tx) {
        attempts++;
        if (attempts === 1) {
          assert(await tx.roaming.stage('alice'));
          rejectCommit = true;
        } else {
          await tx.counters.next('roaming-pressure-test');
        }
      });
      assertEquals(attempts, 2);
      assertEquals(await queryCuts(), [{ sequence: 1 }]);
      assertEquals(events, ['rolled back', 'tenant wake']);
      await issuer.tx(async function stageUnchanged(tx) {
        assert(await tx.roaming.stage('alice'));
        await tx.counters.next('roaming-pressure-test');
      });
      assertEquals(events, ['rolled back', 'tenant wake']);
    } finally {
      readiness.close();
      Turso.prototype.commit = commit;
    }
  } finally {
    await f.close();
  }
});

Deno.test('roaming pressure wakes after durable append even if tenant bookkeeping is refused', async function roamingJournalPressure() {
  const f = await fixture();
  try {
    const id = f.bundle.id;
    const rev = (await f.fp.active()).body.revision;
    const db = await f.home.tenant('logical.test');
    const inventory = new RoamingCuts(f.home, f.ht, f.hp);
    const home = new RoamingCuts(f.home, f.ht, f.hp, undefined, {
      pairing: id,
      selected: new Set(['alice']),
    });
    const devices = new RoamingCuts(f.home, f.ht, f.hp, undefined, {
      pairing: id,
      selected: new Set(['alice']),
      devices: true,
    });
    const execute = Conn.prototype.execute;
    const pressure = new StoragePressureError();
    for (
      const [cuts, version, table] of [
        [inventory, 1, 'roaming_link_cuts'],
        [home, 2, 'roaming_access_cuts'],
        [devices, 3, 'roaming_device_cuts'],
      ] as const
    ) {
      await cuts.pin(id, 'alice');
      const outbound = {
        source: 'home',
        incarnation: id,
        stream: `roaming:v${version}:${rev}:@alice:logical.test`,
      };
      const wakes: ReturnType<typeof streamOf>[][] = [];
      const recordWake = function recordWake(
        streams: readonly ReturnType<typeof streamOf>[],
      ) {
        wakes.push([...streams]);
      };
      Conn.prototype.execute = function refuseBookkeeping(sql, values) {
        return sql.startsWith(`UPDATE ${table} SET record_hash`)
          ? Promise.reject(pressure)
          : execute.call(this, sql, values);
      };
      try {
        assertEquals(await cuts.publish(id, recordWake), true);
        assertEquals(await cuts.publish(id, recordWake), false);
        assertEquals(
          await db.query(
            `SELECT record_hash FROM ${table} WHERE source='home'`,
          ),
          [{ record_hash: null }],
        );
      } finally {
        Conn.prototype.execute = execute;
      }
      const page = await f.hj.page('edge_a', 'out', outbound, 0, {
        maxItems: 10,
        maxBytes: 100000,
      });
      assertEquals(page.records.length, 1);
      assertEquals(wakes, [[streamOf(page.records[0])]]);
      assertEquals(await cuts.publish(id, recordWake), false);
      assertEquals(wakes, [[streamOf(page.records[0])]]);
      assertEquals(
        await db.query(`SELECT record_hash FROM ${table} WHERE source='home'`),
        [{ record_hash: page.records[0].hash }],
      );
    }
  } finally {
    await f.close();
  }
});

Deno.test('roaming v3 waits for the exact receipt despite refused pointer repair', async function roamingReceiptUnderPressure() {
  await withRoamingHttp(async function testReceiptUnderPressure(f) {
    const execute = Conn.prototype.execute;
    const query = Conn.prototype.query;
    const pressure = new StoragePressureError();
    let refuseAppend = true;
    let refused = 0;
    Conn.prototype.execute = function refusePointer(sql, values) {
      if (sql.startsWith('UPDATE roaming_device_cuts SET record_hash')) {
        refused++;
        return Promise.reject(pressure);
      }
      return execute.call(this, sql, values);
    };
    Conn.prototype.query = function refuseRequiredAppend(sql, values) {
      if (refuseAppend && sql.startsWith('INSERT INTO facade_records(')) {
        return Promise.reject(pressure);
      }
      return query.call(this, sql, values);
    };
    const staged = f.waitForStage('home');
    const login = f.login('home', 'PRESSURE_RECEIPT');
    try {
      await Promise.race([staged, login]);
      assertEquals(await assertRejects(() => f.receive('home')), pressure);
      assertEquals(refused, 0);
      refuseAppend = false;
      await f.transfer('home');
      const result = await login;
      assertEquals(result.status, 200);
      assert(typeof result.body.access_token === 'string');
      assertEquals(
        (await f.call('edge', 'account/whoami', result.body.access_token))
          .status,
        200,
      );
      assertEquals(refused, 1);
    } finally {
      Conn.prototype.query = query;
      Conn.prototype.execute = execute;
      await login.catch(function loginWasInterrupted() {});
    }
  }, true);
});

Deno.test('roaming restore holds report an issuer digest once and fence its refresh', async function roamingRestoreHolds() {
  const f = await fixture();
  try {
    await f.ht.tx((tx) => tx.credentials.set('alice', hashPassword(password)));
    const { accessToken, refreshToken } = await loginUser(f.ht, {
      localpart: 'alice',
      password,
      deviceId: 'LAN',
      refresh: true,
    });
    assert(refreshToken);
    const pairing = f.bundle.id;
    const home = new RoamingCuts(f.home, f.ht, f.hp, undefined, {
      pairing,
      selected: new Set(['alice']),
    });
    const db = await f.home.tenant('logical.test');
    assertEquals<unknown>(await db.tx(withholdRestoredRoamingAccess), {
      disposition: 'withheld',
      heldDigests: 0,
    });
    await home.pin(pairing, 'alice');
    await home.publish(pairing);
    for (let attempt = 0; attempt < 2; attempt++) {
      assertEquals<unknown>(await db.tx(withholdRestoredRoamingAccess), {
        disposition: 'withheld',
        heldDigests: 1,
      });
    }
    for (
      const refused of [
        await assertRejects(() => lookupToken(f.ht, accessToken), MatrixError),
        await assertRejects(
          () => consumeRefreshToken(f.ht, refreshToken),
          MatrixError,
        ),
      ]
    ) {
      assertEquals(refused.status, 401);
      assertEquals(refused.responseBody().soft_logout, true);
    }
  } finally {
    await f.close();
  }
});

for (const version of [2, 3] as const) {
  Deno.test(`restore reports withheld roaming v${version} access and accepts a fresh authenticated session`, async function restoredRoamingAccess() {
    const f = await fixture();
    try {
      await f.ht.tx((tx) =>
        tx.credentials.set('alice', hashPassword(password))
      );
      const archived = await issueToken(f.ht, 'alice', 'LAN');
      const revoked = await issueToken(f.ht, 'alice', 'DESKTOP');
      const id = f.bundle.id;
      const selected = {
        pairing: id,
        selected: new Set(['alice']),
        devices: version === 3 ? true as const : undefined,
      };
      const home = new RoamingCuts(f.home, f.ht, f.hp, undefined, selected);
      const edge = new RoamingCuts(f.edge, f.et, f.fp, f.node, selected);
      const revision = (await f.fp.active()).body.revision;
      const stream = {
        source: 'home',
        incarnation: id,
        stream: `roaming:v${version}:${revision}:@alice:logical.test`,
      };
      await home.pin(id, 'alice');
      await home.publish(id);
      const deliverHomeCut = async function deliverHomeCut(
        receiver: RoamingCuts,
        journal: typeof f.ej,
        after: number,
      ) {
        const { records } = await f.hj.page('edge_a', 'out', stream, after, {
          maxItems: 100,
          maxBytes: 100000,
        });
        assertEquals(records.length, 1);
        await journal.receive('home', records);
        assert(await receiver.apply(journal, stream, id));
        return records[0].sequence;
      };
      const bootstrap = await deliverHomeCut(edge, f.ej, 0);
      bindImportedFixture(f, edge);
      assertEquals((await lookupToken(f.et, archived))?.device_id, 'LAN');
      assertEquals((await lookupToken(f.et, revoked))?.device_id, 'DESKTOP');

      const defaults = loadedConfig();
      const config = {
        ...defaults.config,
        server: { ...defaults.config.server, name: 'logical.test' },
        store: { ...defaults.config.store, dir: f.edge.directory },
        media: { ...defaults.config.media, root: f.dir + '/source-media' },
        federation: {
          ...defaults.config.federation,
          enabled: false,
          cert: 'tests/fixtures/tls/localhost.crt',
          key: 'tests/fixtures/tls/localhost.key',
          cacerts: ['tests/fixtures/tls/ca.crt'],
        },
      };
      await Deno.mkdir(config.media.root);
      const bundle = f.dir + '/bundle';
      const settings = { ...defaults, config, configPath: null };
      await createBackup(f.edge, bundle, settings);
      await revokeToken(f.ht, revoked);
      const result = await restoreBackup(bundle, {}, {
        ...settings,
        config: {
          ...config,
          store: { ...config.store, dir: f.dir + '/restored' },
          media: { ...config.media, root: f.dir + '/restored-media' },
        },
      });
      const restored = await f.open('restored');
      try {
        await assertRestoreReport(restored);
        const ingress = await openTenant(restored, 'logical.test');
        const assertArchivedWithheld = async function assertArchivedWithheld() {
          for (const token of [archived, revoked]) {
            const refused = await assertRejects(
              () => lookupToken(ingress, token),
              MatrixError,
            );
            assertEquals(refused.status, 401);
            assertEquals(refused.responseBody().soft_logout, true);
          }
        };
        await assertArchivedWithheld();
        const fresh = await loginUser(f.ht, {
          localpart: 'alice',
          password,
          deviceId: 'LAPTOP',
          refresh: true,
        });
        await home.pin(id, 'alice');
        await home.publish(id);
        const recovered = new RoamingCuts(
          restored,
          ingress,
          f.fp,
          f.node,
          selected,
        );
        const journal = new Journal(await restored.server(), LINK_SUPPORTED);
        assertEquals(await lookupToken(ingress, fresh.accessToken), null);
        await deliverHomeCut(recovered, journal, bootstrap);
        bindImportedFixture({ et: ingress, ej: journal }, recovered);
        assertEquals(
          (await lookupToken(ingress, fresh.accessToken))?.device_id,
          'LAPTOP',
        );
        await assertArchivedWithheld();

        const report = JSON.parse(await Deno.readTextFile(result.reportPath));
        assertEquals(report.sanitation.tenants[0].roamingAccess, {
          disposition: 'withheld',
          heldDigests: 2,
        });
      } finally {
        await restored.close();
      }
    } finally {
      await f.close();
    }
  });
}

Deno.test('a roaming access digest expires on its issuer as well as the peer', async () => {
  const f = await fixture();
  try {
    const token = await issueToken(f.ht, 'alice', 'EXPIRING', Date.now() - 1);
    const selection = { pairing: f.bundle.id, selected: new Set(['alice']) };
    const home = new RoamingCuts(f.home, f.ht, f.hp, undefined, selection);
    const edge = new RoamingCuts(f.edge, f.et, f.fp, f.node, selection);
    const revision = (await f.fp.active()).body.revision;
    const stream = {
      source: 'home',
      incarnation: f.bundle.id,
      stream: `roaming:v2:${revision}:@alice:logical.test`,
    };
    await home.pin(f.bundle.id, 'alice');
    await home.publish(f.bundle.id);
    const { records } = await f.hj.page('edge_a', 'out', stream, 0, {
      maxItems: 100,
      maxBytes: 100000,
    });
    await f.ej.receive('home', records);
    assert(await edge.apply(f.ej, stream, f.bundle.id));
    bindImportedFixture(f, edge);
    for (const ingress of [f.et, f.ht]) {
      const error = await assertRejects(
        () => lookupToken(ingress, token),
        MatrixError,
      );
      assertEquals(error.status, 401);
      assertEquals(error.responseBody().soft_logout, true);
    }
  } finally {
    await f.close();
  }
});
