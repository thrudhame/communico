import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { setConfigForTests } from '#engine/config.ts';
import { ActivityExchange } from '#engine/facade/activity.ts';
import { acceptIngressEdu } from '#engine/facade/ingress-edus.ts';
import { eduState } from '#engine/federation/edus.ts';
import { DeviceOperations } from '#engine/facade/devices.ts';
import { deleteDevices, upsertDevice } from '#engine/tenant/devices.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import {
  importReportOperation,
  listReports,
  reportOperations,
  resolveReport,
  storeReport,
} from '#engine/server/reports.ts';
import {
  AccountSnapshots,
  exportAccountAuth,
} from '#engine/facade/accounts.ts';
import {
  type DomainBootstrap,
  type DomainOperation,
  DomainOperations,
  domainStream,
} from '#engine/facade/domain.ts';
import {
  archiveInput,
  recordRestoreAck,
  RESTORE_OPERATION_PREFIX,
  restoredReplayEntries,
  writeArchivePrefix,
} from '#engine/facade/restore-log.ts';
import type { RegisterOperation } from '#engine/facade/registers.ts';
import {
  enrolledTenant,
  initializeNode,
  loadNode,
} from '#engine/facade/identity.ts';
import {
  AuthLinkHealth,
  FacadeAuth,
  facadeAuthRequest,
} from '#engine/facade/auth.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  clearPurgeable,
  forget,
  forgetOperations,
  importForgetOperation,
  prepareRejoin,
  projectRejoin,
  type RejoinObservation,
} from '#engine/server/membership.ts';
import {
  membershipOf,
  roomsFor,
  slidingListSnapshot,
} from '#engine/server/read.ts';
import { installDirectoryFacts } from '#engine/server/public-replica.ts';
import { installJoinAdmission } from '#engine/server/join-attempts.ts';
import { setJoinObservation } from '#engine/room/hooks.ts';
import {
  join as joinLocal,
  leave as leaveLocal,
} from '#engine/room/membership.ts';
import { project } from '#engine/server/project.ts';
import {
  ingestLocal,
  type PreparedSubmission,
  sendLocal,
} from '#engine/room/ingest.ts';
import { buildInTx } from '#engine/room/build.ts';
import { loadFilter, storeFilter } from '#engine/tenant/filters.ts';
import { issueOpenIdToken, openIdUserInfo } from '#engine/tenant/openid.ts';
import {
  hashToken,
  insertAccessToken,
  issueToken,
  lookupToken,
} from '#engine/tenant/auth.ts';
import {
  listPushers,
  recordPusherChange,
  setPusher,
  upsertPusherRow,
} from '#engine/tenant/pushers.ts';
import { projectTenant } from '#engine/server/project-tenant.ts';
import {
  captureSessionAuthority,
  installSessionAuthority,
} from '#engine/tenant/session-authority.ts';
import { queueBadge } from '#engine/server/push-queue.ts';
import { applyPushPublication } from '#engine/server/notifications.ts';
import { notificationOperations } from '#engine/server/notification-operations.ts';
import {
  capturePresence,
  getPresence,
  onEphemeral,
  setPresence,
  setPresenceValue,
} from '#engine/server/ephemeral.ts';
import { onEventStream } from '#engine/server/stream.ts';
import { presenceStatusReady } from '#engine/server/presence-operations.ts';
import { DelayedEvents } from '#engine/delayed-events.ts';
import { startPushSender } from '#engine/push/sender.ts';
import { drainResources } from '#engine/lifetime.ts';
import { closeApp, openReplicaApp } from '#engine/app.ts';
import { keyStore } from '#engine/federation/keys.ts';
import { ignoredSenders } from '#engine/client/ignored.ts';
import { pathfinder } from '@pathfinder/pathfinder';
import { setAvatarUrl, setDisplayName } from '#engine/tenant/users.ts';
import { Journal } from '#engine/facade/journal.ts';
import { JournalClient } from '#engine/facade/client.ts';
import { JournalReconciler } from '#engine/facade/worker.ts';
import { linkHandler } from '#engine/facade/link.ts';
import { LinkClient } from '#engine/facade/transport.ts';
import { exportOwnerControl, OwnerControls } from '#engine/facade/ownership.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { MembershipOperations } from '#engine/facade/membership.ts';
import { bindRole } from '#engine/facade/role.ts';
import {
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  type LinkRecord,
  object,
  recordHash,
  RETAINED_DOMAIN_CAPABILITY,
} from '#engine/facade/protocol.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openRoom, roomSchema } from '#engine/room/index.ts';
import { createRoom } from '#engine/room/create.ts';
import { joinRemote } from '#engine/room/join.ts';
import { importReplicaGenesis } from '#engine/room/replica.ts';
import { recoverServer } from '#engine/server/startup.ts';
import {
  DirectoryReplicas,
  exportDirectoryReplica,
} from '#engine/facade/directory.ts';
import { appendRecord } from '#engine/facade/journal.ts';
import { exportRoomReplica } from '#engine/facade/replication.ts';
import {
  fakeFetcher,
  fakeKeyResolver,
  makeRemoteServer,
} from './fixtures/remote.ts';
import { makeFakeRoom } from './fixtures/remote-room.ts';
import { testRemoteServer, testSigner } from './fixtures/signer.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import {
  accountDataMax,
  captureAccountData,
  captureAccountDataOperations,
  getAccountData,
  listGlobalAccountData,
  listGlobalAccountDataSince,
  listRoomAccountData,
  putAccountData,
  updateRoomTag,
} from '#engine/tenant/accountdata.ts';
import {
  captureProfileOperations,
  getPublicProfile,
  setProfileField,
} from '#engine/tenant/profiles.ts';
import {
  capturePushRuleOperations,
  pushStreamSeq,
  putRule,
  rulesetFor,
  setRuleEnabled,
} from '#engine/tenant/pushrules.ts';
import {
  importRegisterOperation,
  readRegister,
  writeRegister,
} from '#engine/facade/registers.ts';
import {
  receiptOperations,
  recordReceiptOperation,
} from '#engine/server/receipt-operations.ts';

async function fixture(
  option: boolean | string = true,
  reader: () => import('#engine/facade/protocol.ts').DomainReaderVersion = () =>
    2,
) {
  const applyAuth = option !== false;
  const token = typeof option === 'string' ? option : undefined;
  const dir = await Deno.makeTempDir({ prefix: 'facade-domain-link-' });
  const open = (side: string) =>
    openStore({
      dir: dir + '/' + side,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, {
      schemas: { server: serverSchema, tenant: tenantSchema, room: roomSchema },
    });
  const home = await open('home'), edge = await open('edge');
  await bindRole(home, { role: 'home', server: 'logical.test', node: '' });
  await bindRole(edge, {
    role: 'facade',
    server: 'logical.test',
    node: 'edge_a',
  });
  const ht = await openTenant(home, 'logical.test', { create: true });
  await ht.tx(async (tx) => {
    await tx.users.insert('alice', 'Alice');
    await tx.users.insert('bob', 'Bob');
  });
  const node = await initializeNode(
    await edge.server(),
    'logical.test',
    'edge_a',
  );
  const hp = new Pairings(
    await home.server(),
    ht.signer(),
    ht.publicB64,
    'a'.repeat(64),
  );
  const fp = new Pairings(
    await edge.server(),
    node.signer(),
    node.publicKey,
    'b'.repeat(64),
    node,
  );
  const bundle = await hp.create({
    node: 'edge_a',
    url: 'https://facade.test',
    facadePin: 'b'.repeat(64),
    expires: Date.now() + 60000,
    required: [...LINK_CAPABILITIES],
  });
  await fp.accept(bundle);
  await hp.confirm(
    bundle.id,
    await fp.complete(
      bundle.id,
      await hp.grant(
        bundle.id,
        await fp.challenge(bundle.id, bundle.secret, 'a'.repeat(64)),
      ),
      'a'.repeat(64),
    ),
  );
  const et = await enrolledTenant(edge, fp, 'logical.test', 'edge_a');
  const hj = new Journal(await home.server(), LINK_SUPPORTED),
    ej = new Journal(await edge.server(), LINK_SUPPORTED);
  const owners = new OwnerControls(
    await edge.server(),
    await edge.tenant('logical.test'),
    fp,
    node,
  );
  const control = await exportOwnerControl(home, ht, hp, bundle.id);
  await ej.receive('home', [control]);
  await owners.apply(ej, control);
  const auth = await exportAccountAuth(home, ht, hp, bundle.id, 'alice', false);
  await ej.receive('home', [auth]);
  if (applyAuth) {
    await new AccountSnapshots(edge, et, fp, owners).apply(ej, auth);
  }
  const domains = new DomainOperations(home, ht, hp);
  const hs = {
      apply: domains.apply.bind(domains),
      export: (localpart: string, pairing?: string) =>
        domains.export(localpart, pairing, reader()),
      bootstrap: (localpart: string, pairing: string) =>
        domains.bootstrap(localpart, pairing, reader()),
    },
    es = new DomainOperations(edge, et, fp, node);
  if (token) {
    const hash = await hashToken(token);
    await (await edge.tenant('logical.test')).tx((conn) =>
      insertAccessToken(conn, hash, 'alice', null, null)
    );
  }
  return {
    dir,
    open,
    home,
    edge,
    ht,
    et,
    hp,
    fp,
    hj,
    ej,
    owners,
    auth,
    node,
    bundle,
    hs,
    es,
    capture: () =>
      (home.tenant('logical.test')).then((db) =>
        db.tx(async (conn) => {
          await captureAccountDataOperations(conn, 'alice');
          await captureProfileOperations(conn, 'alice');
          await capturePushRuleOperations(conn, 'alice', 'logical.test');
        })
      ),
    async toEdge(records: LinkRecord[]) {
      for (const record of records) {
        await ej.receive('home', [record]);
        await es.apply(ej, record);
      }
    },
    async close() {
      await home.close();
      await edge.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('domain bootstrap reuses unchanged signed records and still sends domain-only changes', async function reuseDomainBootstrap() {
  const f = await fixture();
  try {
    const bootstrap = () => f.hs.bootstrap('alice', f.bundle.id);
    const initial = await bootstrap();
    assert(initial.length > 0);
    await f.toEdge(initial);

    let signatures = 0;
    const originalSigner = f.ht.signer;
    f.ht.signer = function countDomainSignatures(...args) {
      signatures++;
      return originalSigner.apply(this, args);
    };
    assertEquals(await bootstrap(), initial);
    assertEquals(signatures, 0, 'unchanged domain records were signed again');

    await putAccountData(f.ht, 'alice', '', 'domain.suffix', { ready: true });
    await f.toEdge(await bootstrap());
    assert(signatures > 0);
    assertEquals(
      await getAccountData(f.et, 'alice', '', 'domain.suffix'),
      { ready: true },
    );
  } finally {
    await f.close();
  }
});

async function activityFixture() {
  const f = await fixture();
  await upsertDevice(f.ht, 'alice', 'LAN', 'LAN');
  const device = await deviceIdentity(f.ht, 'alice', 'LAN');
  const auth = await exportAccountAuth(
    f.home,
    f.ht,
    f.hp,
    f.bundle.id,
    'alice',
    false,
  );
  await f.ej.receive('home', [auth]);
  await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(f.ej, auth);
  const keys = new DeviceOperations(f.home, f.ht, f.hp);
  const edgeKeys = new DeviceOperations(f.edge, f.et, f.fp, f.node);
  for (const record of await keys.bootstrap('alice', f.bundle.id)) {
    await f.ej.receive('home', [record]);
    await edgeKeys.apply(f.ej, record);
  }
  await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
  const home = new ActivityExchange(f.home, f.ht, f.hp);
  const edge = new ActivityExchange(f.edge, f.et, f.fp, f.node);
  return { ...f, device, homeActivity: home, edgeActivity: edge };
}

Deno.test('PAIR503: live remote presence follows the home room audience and original timestamp', async (t) => {
  for (const presence of ['online', 'unavailable']) {
    await t.step(presence, async () => {
      const f = await activityFixture();
      const user = '@remote:remote.test';
      const outsider = '@outsider:remote.test';
      const self = 'logical.test';
      try {
        const home = await f.home.server(), edge = await f.edge.server();
        const edus = eduState(edge, self, f.edge);
        const receivedMs = Date.now() - (presence === 'online' ? 0 : 75_000);
        const lastActiveAgo = 120_000;
        const status = presence === 'online'
          ? 'Update for room members'
          : undefined;
        const push = (user_id: string) => ({
          user_id,
          presence,
          last_active_ago: lastActiveAgo,
          currently_active: false,
          ...(status === undefined ? {} : { status_msg: status }),
        });
        const join = async (db: typeof home, member: string) => {
          await db.execute('INSERT INTO memberships VALUES(?,?,?,?,?)', [
            member,
            '!shared:logical.test',
            'join',
            '$join',
            1,
          ]);
        };
        for (const member of ['@alice:logical.test', user]) {
          await join(home, member);
          if (presence === 'unavailable') await join(edge, member);
        }
        await acceptIngressEdu(
          'remote.test',
          self,
          {
            edu_type: 'm.presence',
            content: { push: [push(user), push(outsider)] },
          },
          edus,
          'f2',
          undefined,
          receivedMs,
        );
        if (presence === 'online') {
          assertEquals((await getPresence(edge, user)).presence, 'offline');
        }
        const wire = await f.edgeActivity.capture(f.bundle.id);
        assertEquals(
          object(await f.edgeActivity.capture(f.bundle.id, false))
            .remotePresence,
          undefined,
        );
        await f.homeActivity.apply(f.bundle.id, wire, () => 0);
        const reported = await getPresence(home, user);
        assertEquals(reported.presence, presence);
        assertEquals(reported.statusMsg, status ?? null);
        assertEquals(reported.lastActiveMs, receivedMs - lastActiveAgo);
        await f.homeActivity.apply(f.bundle.id, wire, () => 0);
        assertEquals((await getPresence(home, user)).seq, reported.seq);
        assertEquals(
          await home.query('SELECT 1 FROM presence WHERE user_id=?', [
            outsider,
          ]),
          [],
        );
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('live activity wire binds local generation to retained device creation', async () => {
  const f = await activityFixture();
  try {
    await setPresenceValue(
      await f.home.server(),
      '@alice:logical.test',
      'online',
      f.device,
    );
    const snapshot = object(await f.homeActivity.capture(f.bundle.id));
    const values = snapshot.presence as Record<string, unknown>[];
    assertEquals(values.length, 1);
    assertEquals(values[0].userId, '@alice:logical.test');
    assertEquals(values[0].deviceId, 'LAN');
    assertEquals(typeof values[0].deviceIncarnation, 'string');
    assertEquals(values[0].generation, undefined);
    assert(
      snapshot.incarnation !== f.bundle.id,
      'pairing is not publication incarnation',
    );
    await f.edgeActivity.apply(f.bundle.id, snapshot, () => 0);
    assertEquals(
      (await getPresence(await f.edge.server(), '@alice:logical.test'))
        .presence,
      'online',
    );
    assertEquals(
      object(await f.edgeActivity.capture(f.bundle.id)).presence,
      [],
      'no imported observation re-export',
    );
  } finally {
    await f.close();
  }
});

Deno.test('live activity wire admits even empty views through current grant and control', async () => {
  const f = await activityFixture();
  try {
    const snapshot = await f.homeActivity.capture(f.bundle.id);
    await (await f.edge.server()).execute(
      'DELETE FROM facade_owner_activation',
    );
    await assertRejects(() =>
      f.edgeActivity.apply(f.bundle.id, snapshot, () => 0)
    );
    await assertRejects(() => f.edgeActivity.capture(f.bundle.id));
  } finally {
    await f.close();
  }
});

Deno.test('live activity wire rejects unknown and forged device creations before presence effects', async () => {
  const f = await activityFixture();
  try {
    const snapshot = object(await f.homeActivity.capture(f.bundle.id));
    const forged = {
      ...snapshot,
      presence: [{
        userId: '@alice:logical.test',
        deviceId: 'LAN',
        deviceIncarnation: 'not-a-creation',
        presence: 'online',
        remainingMs: 30000,
        lastActiveAgo: 0,
      }],
    };
    await assertRejects(() =>
      f.edgeActivity.apply(f.bundle.id, forged, () => 0)
    );
    assertEquals(
      (await getPresence(await f.edge.server(), '@alice:logical.test'))
        .presence,
      'offline',
    );
  } finally {
    await f.close();
  }
});

Deno.test('live activity wire preserves source, account, deletion and expiry boundaries', async (t) => {
  const f = await activityFixture();
  try {
    const user = '@alice:logical.test';
    const server = await f.edge.server();
    await setPresenceValue(await f.home.server(), user, 'online', f.device);
    const snapshot = await f.homeActivity.capture(f.bundle.id);
    assertEquals(snapshot.presence.length, 1);
    await t.step(
      'binding substitution cannot name a different source or grant',
      async () => {
        for (
          const key of [
            'source',
            'incarnation',
            'pairing',
            'server',
            'grantRevision',
            'ownerRevision',
          ] as const
        ) {
          await assertRejects(() =>
            f.edgeActivity.apply(f.bundle.id, {
              ...snapshot,
              [key]: typeof snapshot[key] === 'number'
                ? Number(snapshot[key]) + 1
                : 'substituted',
            }, () => 0)
          );
        }
        assertEquals((await getPresence(server, user)).presence, 'offline');
      },
    );
    await t.step(
      'wire parser refuses numbers, duplicates and undeclared activity fields',
      async () => {
        for (
          const presence of [
            [{ ...snapshot.presence[0], remainingMs: 0.1 }],
            [{ ...snapshot.presence[0], lastActiveAgo: -1 }],
            [{ ...snapshot.presence[0], generation: 1 }],
            [snapshot.presence[0], snapshot.presence[0]],
          ]
        ) {
          await assertRejects(() =>
            f.edgeActivity.apply(
              f.bundle.id,
              { ...snapshot, presence },
              () => 0,
            )
          );
        }
        assertEquals((await getPresence(server, user)).presence, 'offline');
      },
    );
    await t.step(
      'missing room proof refuses the whole candidate before presence effects',
      async () => {
        await assertRejects(() =>
          f.edgeActivity.apply(f.bundle.id, {
            ...snapshot,
            typing: [{
              userId: user,
              deviceId: 'LAN',
              deviceIncarnation: snapshot.presence[0].deviceIncarnation,
              roomId: '!missing:logical.test',
              membership: '$missing',
              remainingMs: 30000,
            }],
          }, () => 0)
        );
        assertEquals((await getPresence(server, user)).presence, 'offline');
      },
    );
    await t.step(
      'unapplied selected account is unavailable, unrelated accounts do not block',
      async () => {
        const changed = await exportAccountAuth(
          f.home,
          f.ht,
          f.hp,
          f.bundle.id,
          'alice',
          false,
        );
        await f.ej.receive('home', [changed]);
        await assertRejects(() =>
          f.edgeActivity.apply(f.bundle.id, snapshot, () => 0)
        );
        await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(
          f.ej,
          changed,
        );
        const other = await exportAccountAuth(
          f.home,
          f.ht,
          f.hp,
          f.bundle.id,
          'bob',
          false,
        );
        await f.ej.receive('home', [other]);
        await f.edgeActivity.apply(f.bundle.id, snapshot, () => 0);
        assertEquals((await getPresence(server, user)).presence, 'online');
      },
    );
    await t.step(
      'round trip age and empty source replacement expire the existing owner',
      async () => {
        await f.edgeActivity.apply(f.bundle.id, snapshot, () => 31000);
        assertEquals((await getPresence(server, user)).presence, 'offline');
        await f.edgeActivity.apply(f.bundle.id, snapshot, () => 0);
        assertEquals((await getPresence(server, user)).presence, 'online');
        await f.edgeActivity.apply(
          f.bundle.id,
          { ...snapshot, presence: [] },
          () => 0,
        );
        assertEquals((await getPresence(server, user)).presence, 'offline');
      },
    );
    await t.step(
      'activity ages floor at epoch without renewing expiry',
      async () => {
        const before = Date.now();
        const age = 12;
        await f.edgeActivity.apply(f.bundle.id, {
          ...snapshot,
          presence: [{
            ...snapshot.presence[0],
            lastActiveAgo: Number.MAX_SAFE_INTEGER,
          }],
        }, () => age);
        const [held] = await server.query(
          'SELECT last_active_ms,last_sync_ms FROM presence_observations WHERE user_id=? AND node=?',
          [user, 'home'],
        );
        const after = Date.now();
        await f.edgeActivity.apply(
          f.bundle.id,
          { ...snapshot, presence: [] },
          () => 0,
        );
        const offset = snapshot.presence[0].remainingMs - age - 30000;
        assertEquals(held.last_active_ms, 0);
        assert(Number(held.last_sync_ms) >= before + offset);
        assert(Number(held.last_sync_ms) <= after + offset);
      },
    );
    await t.step(
      'missing selection is not an empty admitted account',
      async () => {
        const db = await f.edge.tenant('logical.test');
        await db.execute(
          "DELETE FROM account_auth_snapshots WHERE localpart='alice'",
        );
        await assertRejects(() =>
          f.edgeActivity.apply(f.bundle.id, snapshot, () => 0)
        );
        assertEquals((await getPresence(server, user)).presence, 'offline');
      },
    );
    await t.step(
      'retired local execution generation is never exported',
      async () => {
        await deleteDevices(f.ht, 'alice', ['LAN']);
        await upsertDevice(f.ht, 'alice', 'LAN', 'recreated');
        assertEquals((await f.homeActivity.capture(f.bundle.id)).presence, []);
        const current = await deviceIdentity(f.ht, 'alice', 'LAN');
        await setPresenceValue(await f.home.server(), user, 'online', current);
        const recreated = await f.homeActivity.capture(f.bundle.id);
        assertEquals(recreated.presence.length, 1);
        assert(
          recreated.presence[0].deviceIncarnation !==
            snapshot.presence[0].deviceIncarnation,
        );
        await (await f.home.server()).execute(
          'DELETE FROM facade_exports WHERE scope=?',
          ['auth:' + user],
        );
        assertEquals(
          (await f.homeActivity.capture(f.bundle.id)).presence,
          [],
          'unselected local activity is not exported',
        );
      },
    );
  } finally {
    await f.close();
  }
});

Deno.test('live activity dependencies distinguish absent creation from conflicting creation', async (t) => {
  const f = await activityFixture();
  try {
    const user = '@alice:logical.test';
    await setPresenceValue(await f.home.server(), user, 'online', f.device);
    const snapshot = await f.homeActivity.capture(f.bundle.id);
    const candidate = { ...snapshot.presence[0], deviceId: 'MISSING' };
    for (const kind of ['presence', 'typing']) {
      await t.step(kind, async () => {
        const values = kind === 'presence' ? [candidate] : [{
          userId: user,
          deviceId: 'MISSING',
          deviceIncarnation: candidate.deviceIncarnation,
          roomId: '!missing:logical.test',
          membership: '$missing',
          remainingMs: 30000,
        }];
        const error = await assertRejects(
          () =>
            f.edgeActivity.apply(f.bundle.id, {
              ...snapshot,
              presence: [],
              [kind]: values,
            }, () => 0),
          LinkError,
        );
        assertEquals(
          error.status,
          503,
          'missing creation remains a retryable dependency',
        );
      });
    }
    const conflict = await assertRejects(
      () =>
        f.edgeActivity.apply(f.bundle.id, {
          ...snapshot,
          presence: [{
            ...snapshot.presence[0],
            deviceIncarnation: 'substituted',
          }],
        }, () => 0),
      LinkError,
    );
    assertEquals(conflict.status, 403);
    assertEquals(
      (await getPresence(await f.edge.server(), user)).presence,
      'offline',
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain rolling readers: status requires its reader before receipt or activation', async () => {
  const f = await fixture();
  try {
    // The pre-status reader supported domain-operation/1. Its journal and
    // negotiation implementations are unchanged; only the reader set differs.
    const old = new Journal(
      await f.edge.server(),
      LINK_SUPPORTED.filter((cap) =>
        cap.type !== 'domain-operation' || cap.version === 1
      ),
    );
    const server = await f.home.server();
    await setPresence(server, '@alice:logical.test', 'online', 'new status');
    const bootstrap = await f.hs.bootstrap('alice', f.bundle.id);
    const status = bootstrap.filter((record) => {
      const body =
        (record.payload as { body: DomainBootstrap | DomainOperation }).body;
      return body.kind === 'domain-bootstrap' ||
        body.operation.kind === 'presence-status';
    });
    assertEquals(status.length, 2);
    const before = await old.heads('home', 'in', bootstrap[0]);
    await assertRejects(
      () => old.receive('home', bootstrap),
      LinkError,
      'unsupported record type',
    );
    assertEquals(status.map((record) => record.version), [2, 2]);
    assertEquals(await old.heads('home', 'in', bootstrap[0]), before);
    assertEquals(await old.pending('home', bootstrap[0]), []);
    await assertRejects(
      async () => getPresence(await f.edge.server(), '@alice:logical.test'),
      MatrixError,
      'presence status unavailable',
    );
    await f.toEdge(bootstrap);
    assertEquals(
      (await getPresence(await f.edge.server(), '@alice:logical.test'))
        .statusMsg,
      'new status',
    );
    await putAccountData(f.ht, 'alice', '', 'rolling.control', {
      unchanged: true,
    });
    const legacy = await f.hs.export('alice', f.bundle.id);
    const account = legacy.filter((record) =>
      (record.payload as { body: DomainOperation }).body.operation.kind ===
        'account-data'
    );
    assert(account.length > 0);
    assert(account.every((record) => record.version === 1));
  } finally {
    await f.close();
  }
});

Deno.test('domain rolling upgrade preserves account data and continues after the v1 applied cut', async () => {
  let client: JournalClient;
  const f = await fixture(true, () => client.domainReaderVersion ?? 1);
  try {
    const legacy = new Journal(
      await f.edge.server(),
      LINK_SUPPORTED.filter((cap) =>
        cap.type !== 'domain-operation' || cap.version === 1
      ),
    );
    const limits = { maxItems: 100, maxBytes: 1_000_000 };
    let journal = legacy;
    const endpoint = (journal: Journal) =>
      linkHandler({
        server: 'logical.test',
        node: f.node.node,
        incarnation: f.node.incarnation,
        pairings: () => Promise.resolve(f.fp),
        journal,
        limits,
        changed: async () => {
          for (const stream of await journal.streams('home', 'in')) {
            if (stream.stream.startsWith('domain:')) {
              while (await f.es.apply(journal, stream)) { /* drain */ }
            }
          }
        },
      });
    let handle = endpoint(legacy);
    const url = 'https://facade.test';
    const wire = new LinkClient({ cert: '', key: '', ca: [] }, {
      url,
      pin: 'b'.repeat(64),
    });
    wire.fetch = async (path, init) => {
      const response = await handle(
        new Request(new URL(path, url), init),
        'a'.repeat(64),
      );
      if (journal === legacy && path.endsWith('/hello') && response.ok) {
        const { supported: _unsupportedByLegacyHello, ...body } = await response
          .json();
        return Response.json(body);
      }
      return response;
    };
    client = new JournalClient(wire, {
      server: 'logical.test',
      node: f.node.node,
      incarnation: f.node.incarnation,
      pairing: f.bundle.id,
      revision: (await f.fp.active()).body.revision,
    }, async () => {
      assertEquals((await f.hp.connection(f.bundle.id)).state, 'paired');
    });
    assertEquals(client.domainReaderVersion, undefined);
    await client.hello();
    assertEquals(client.domainReaderVersion, 1);
    const drain = async (stream: LinkRecord) => {
      const { applied } = await journal.heads('home', 'in', stream);
      const { head, records } = await f.hj.page(
        'edge_a',
        'out',
        stream,
        applied.sequence,
        limits,
      );
      const ack = await client.push(stream, records, applied, undefined, head);
      assertEquals(ack.applied, head);
      return records;
    };
    await setPresence(
      await f.home.server(),
      '@alice:logical.test',
      'online',
      'retained status',
    );
    await putAccountData(f.ht, 'alice', '', 'rolling.first', { before: 1 });
    const [stream] = await f.hs.bootstrap('alice', f.bundle.id);
    await drain(stream);
    assertEquals(await getAccountData(f.et, 'alice', '', 'rolling.first'), {
      before: 1,
    });
    await putAccountData(f.ht, 'alice', '', 'rolling.second', { before: 2 });
    await f.hs.bootstrap('alice', f.bundle.id);
    await drain(stream);
    assertEquals(await getAccountData(f.et, 'alice', '', 'rolling.second'), {
      before: 2,
    });
    const cut = (await legacy.heads('home', 'in', stream)).applied;
    const legacySequence = await accountDataMax(f.et, 'alice');
    const prefix =
      (await f.hj.page('edge_a', 'out', stream, 0, limits)).records;
    assert(prefix.every((record) => record.version === 1));

    // This test covers the existing v1 -> v2 transition specifically, not
    // the later backup-delta reader upgrade.
    journal = new Journal(
      await f.edge.server(),
      LINK_SUPPORTED.filter((cap) =>
        cap.type !== 'domain-operation' || cap.version <= 2
      ),
    );
    handle = endpoint(journal);
    await f.hs.bootstrap('alice', f.bundle.id);
    assertEquals(await drain(stream), []);

    const hello = await client.hello();
    assertEquals(
      hello.incoming.find((entry) => entry.stream === stream.stream)?.applied,
      cut,
    );
    assertEquals(client.domainReaderVersion, 2);
    await f.hs.bootstrap('alice', f.bundle.id);
    const upgrade = await drain(stream);
    assertEquals(upgrade[0].sequence, cut.sequence + 1);
    assertEquals(upgrade[0].previous, cut.hash);
    assert(upgrade.every((record) => record.version === 2));
    assertEquals(await accountDataMax(f.et, 'alice'), legacySequence);
    assertEquals(
      (await getPresence(await f.edge.server(), '@alice:logical.test'))
        .statusMsg,
      'retained status',
    );
    await putAccountData(f.ht, 'alice', '', 'rolling.third', { after: 3 });
    await f.hs.bootstrap('alice', f.bundle.id);
    const suffix = await drain(stream);
    assertEquals(await getAccountData(f.et, 'alice', '', 'rolling.third'), {
      after: 3,
    });
    const complete =
      (await f.hj.page('edge_a', 'out', stream, 0, limits)).records;
    assertEquals(complete, [...prefix, ...upgrade, ...suffix]);
    assertEquals(
      new Set(complete.map((record) => record.operationId)).size,
      complete.length,
    );
    await f.hs.bootstrap('alice', f.bundle.id);
    assertEquals(await drain(stream), []);

    const metadata = {
      algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
      auth_data: { public_key: 'test' },
    };
    const data = {
      first_message_index: 0,
      forwarded_count: 0,
      is_verified: true,
      session_data: { ciphertext: 'legacy' },
    };
    await f.ht.tx(async (tx) => {
      await tx.keyBackup.version('alice', 'post', undefined, metadata);
      await tx.keyBackup.keys('alice', 'put', '1', 'room', 'legacy', data);
    });
    await f.hs.bootstrap('alice', f.bundle.id);
    assert((await drain(stream)).every((record) => record.version <= 2));
    const cutV2 = (await journal.heads('home', 'in', stream)).applied;
    assertEquals(
      await f.et.tx((tx) =>
        tx.keyBackup.keys('alice', 'get', '1', 'room', 'legacy')
      ),
      data,
    );
    await assertRejects(
      () =>
        f.et.tx((tx) =>
          tx.keyBackup.keys('alice', 'put', '1', 'room', 'new', data)
        ),
      Error,
      'operation requires home ingress',
    );

    journal = f.ej;
    handle = endpoint(journal);
    await client.hello();
    assertEquals(client.domainReaderVersion, 3);
    await f.hs.bootstrap('alice', f.bundle.id);
    const backupUpgrade = await drain(stream);
    assertEquals(backupUpgrade[0].previous, cutV2.hash);
    assertEquals(backupUpgrade[0].sequence, cutV2.sequence + 1);
    assert(backupUpgrade.every((record) => record.version === 3));
    assertEquals(
      await f.ht.tx((tx) => tx.keyBackup.version('alice', 'get', '1')),
      await f.et.tx((tx) => tx.keyBackup.version('alice', 'get', '1')),
    );
    const facadeUpload = await f.et.tx((tx) =>
      tx.keyBackup.keys('alice', 'put', '1', 'room', 'new', data)
    );
    assertEquals(facadeUpload.count, 2);
  } finally {
    await f.close();
  }
});

Deno.test('domain presence status: bootstrap and causal suffix preserve status without replaying activity', async () => {
  const f = await fixture();
  try {
    const user = '@alice:logical.test';
    const home = await f.home.server(), edge = await f.edge.server();
    await setPresence(home, user, 'online', 'home status');
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(records);
    assertEquals((await getPresence(edge, user)).statusMsg, 'home status');
    assertEquals((await getPresence(edge, user)).presence, 'offline');
    await setPresenceValue(edge, user, 'unavailable', {
      deviceId: 'PHONE',
      generation: 1,
    });
    await setPresence(home, user, 'offline', 'new home status');
    const suffix = await f.hs.export('alice', f.bundle.id);
    await f.toEdge(suffix);
    assertEquals((await getPresence(edge, user)).statusMsg, 'new home status');
    assertEquals((await getPresence(edge, user)).presence, 'unavailable');
    await setPresence(edge, user, 'offline', 'edge successor');
    for (const record of await f.es.export('alice', f.bundle.id)) {
      await f.hj.receive('edge_a', [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    assertEquals((await getPresence(home, user)).statusMsg, 'edge successor');
    assertEquals((await getPresence(home, user)).presence, 'offline');
    await f.toEdge(records);
    assertEquals((await getPresence(edge, user)).statusMsg, 'edge successor');
  } finally {
    await f.close();
  }
});

Deno.test('domain presence status: an unrelated control cannot reject the delivering pairing', async () => {
  const f = await fixture();
  const second = await f.open('second-edge');
  try {
    const user = '@alice:logical.test';
    const server = await second.server();
    await bindRole(second, {
      role: 'facade',
      server: 'logical.test',
      node: 'edge_b',
    });
    const node = await initializeNode(server, 'logical.test', 'edge_b');
    const fp = new Pairings(
      server,
      node.signer(),
      node.publicKey,
      'c'.repeat(64),
      node,
    );
    const randomUUID = crypto.randomUUID;
    let bundle;
    try {
      crypto.randomUUID = () => '00000000-0000-4000-8000-000000000000';
      bundle = await f.hp.create({
        node: 'edge_b',
        url: 'https://second.test',
        facadePin: 'c'.repeat(64),
        expires: Date.now() + 60_000,
        required: [...LINK_CAPABILITIES],
      });
    } finally {
      crypto.randomUUID = randomUUID;
    }
    await fp.accept(bundle);
    await f.hp.confirm(
      bundle.id,
      await fp.complete(
        bundle.id,
        await f.hp.grant(
          bundle.id,
          await fp.challenge(bundle.id, bundle.secret, 'a'.repeat(64)),
        ),
        'a'.repeat(64),
      ),
    );
    // Tenant authority supports one selected edge. The second enrollment can
    // still leave a signed server control installed before tenant refusal.
    await assertRejects(
      () => exportOwnerControl(f.home, f.ht, f.hp, bundle.id),
      MatrixError,
      'operation owner unavailable',
    );
    const home = await f.home.server();
    await home.tx(async (tx) => {
      const [held] = await tx.query(
        'SELECT * FROM facade_owner_activation WHERE pairing=?',
        [f.bundle.id],
      );
      const [signed] = await tx.query(
        'SELECT * FROM facade_owner_controls WHERE pairing=? AND revision=?',
        [held.pairing, held.revision],
      );
      // Exercise the order in which the unrelated row is encountered first.
      // Keep the exact activation and all signed controls unchanged.
      await tx.execute('DELETE FROM facade_owner_activation WHERE pairing=?', [
        f.bundle.id,
      ]);
      await tx.execute(
        'DELETE FROM facade_owner_controls WHERE pairing=? AND revision=?',
        [held.pairing, held.revision],
      );
      await tx.execute('INSERT INTO facade_owner_controls VALUES(?,?,?,?)', [
        signed.pairing,
        signed.revision,
        signed.body_hash,
        signed.signed_json,
      ]);
      await tx.execute('INSERT INTO facade_owner_activation VALUES(?,?,?)', [
        held.pairing,
        held.revision,
        held.body_hash,
      ]);
    });
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await setPresence(await f.edge.server(), user, 'online', 'admitted edge');
    const records = await f.es.export('alice');
    assertEquals(records.length, 1);
    await f.hj.receive(f.node.node, records);
    assertEquals(await f.hs.apply(f.hj, records[0], f.bundle.id), true);
    assertEquals(
      (await f.hj.heads(f.node.node, 'in', records[0])).applied.hash,
      records[0].hash,
    );
    assertEquals((await getPresence(home, user)).statusMsg, 'admitted edge');
  } finally {
    await second.close();
    await f.close();
  }
});

Deno.test('domain rolling readers: legacy bootstrap cannot enable status and downgraded status cannot apply', async () => {
  const f = await fixture();
  try {
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(records);
    const payload = structuredClone(records.at(-1)!.payload) as {
      body: DomainBootstrap;
      signature: string;
    };
    delete payload.body.presenceStatus;
    payload.signature = await f.ht.signer().sign(canonicalJson(payload.body));
    const legacy = await appendRecordForBackup(f, payload);
    assertEquals(legacy.version, 1);
    await f.toEdge([legacy]);
    assertEquals(
      await getAccountData(f.et, 'alice', '', 'rolling.absent'),
      null,
    );
    await assertRejects(
      async () => getPresence(await f.edge.server(), '@alice:logical.test'),
      MatrixError,
      'presence status unavailable',
    );
    await setPresence(
      await f.home.server(),
      '@alice:logical.test',
      'online',
      'new status',
    );
    const suffix = await f.hs.export('alice', f.bundle.id);
    const record = suffix.find((record) => record.sequence > legacy.sequence)!;
    assertEquals(record.version, 2);
    const { hash: _hash, ...body } = { ...record, version: 1 };
    const downgraded = { ...body, hash: recordHash(body) };
    await f.ej.receive('home', [downgraded]);
    const before = await f.ej.heads('home', 'in', downgraded);
    await assertRejects(
      () => f.es.apply(f.ej, downgraded),
      LinkError,
      'domain operation requires status reader',
    );
    assertEquals(await f.ej.heads('home', 'in', downgraded), before);
  } finally {
    await f.close();
  }
});

Deno.test('domain presence status: completeness, concurrent losers, observed clear and cold reopen', async () => {
  const f = await fixture();
  let cold: Awaited<ReturnType<typeof f.open>> | undefined;
  try {
    const user = '@alice:logical.test';
    const home = await f.home.server(), edge = await f.edge.server();
    await assertRejects(
      () => getPresence(edge, user),
      MatrixError,
      'presence status unavailable',
    );
    await edge.execute(
      "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'join','$join',0)",
      [user, '!status:logical.test'],
    );
    await assertRejects(
      () => edge.tx((conn) => capturePresence(conn, user, edge, [user])),
      MatrixError,
      'presence status unavailable',
    );
    const bulk = await edge.tx((conn) => capturePresence(conn, user, edge));
    assertEquals(bulk.rows.get(user)?.statusMsg, null);
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    assertEquals((await getPresence(edge, user)).statusMsg, null);
    await setPresence(home, user, 'online', 'concurrent home');
    await setPresence(edge, user, 'unavailable', 'concurrent edge');
    const fromHome = await f.hs.export('alice', f.bundle.id);
    const fromEdge = await f.es.export('alice', f.bundle.id);
    await f.toEdge(fromHome);
    for (const record of fromEdge) {
      await f.hj.receive('edge_a', [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    assertEquals((await getPresence(home, user)).statusMsg, 'concurrent home');
    assertEquals((await getPresence(edge, user)).statusMsg, 'concurrent home');
    const view = await edge.tx((conn) =>
      readRegister(conn, JSON.stringify(['presence-status', 'alice']))
    );
    assertEquals(view.frontier.length, 2);
    assert(
      view.conflicts.some((op) =>
        JSON.parse(op.payload).status === 'concurrent edge'
      ),
    );
    await setPresence(edge, user, 'offline');
    assertEquals((await getPresence(edge, user)).statusMsg, null);
    const cleared = await getPresence(edge, user);
    await f.toEdge(fromHome);
    assertEquals(await getPresence(edge, user), cleared);
    await f.edge.close();
    cold = await f.open('edge');
    assertEquals(
      (await getPresence(await cold.server(), user)).statusMsg,
      null,
    );
  } finally {
    await cold?.close();
    await f.close();
  }
});

Deno.test('domain presence status: an unready co-member cannot withhold the snapshot or reveal status', async () => {
  const f = await fixture();
  try {
    const edge = await f.edge.server();
    const alice = '@alice:logical.test', bob = '@bob:logical.test';
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    for (const user of [alice, bob]) {
      await edge.execute(
        "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'join','$join',0)",
        [user, '!status:logical.test'],
      );
    }
    await edge.execute(
      "INSERT INTO presence(user_id,presence,status_msg,last_active_ms,seq) VALUES(?,'offline','unproved',0,0)",
      [bob],
    );
    const view = await edge.tx((conn) => capturePresence(conn, alice, edge));
    assert(view.rows.has(alice));
    assertEquals(view.rows.get(bob)?.statusMsg, null);
    await assertRejects(
      () => getPresence(edge, bob),
      MatrixError,
      'presence status unavailable',
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain presence status: stale pairing inventory and missing activation cannot authorize a read or write', async () => {
  const f = await fixture();
  try {
    const user = '@alice:logical.test';
    const edge = await f.edge.server();
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await edge.execute('UPDATE facade_scopes SET incarnation=? WHERE scope=?', [
      'retired-pairing',
      'presence-status:' + user,
    ]);
    await assertRejects(
      () => getPresence(edge, user),
      MatrixError,
      'presence status unavailable',
    );
    await edge.execute('UPDATE facade_scopes SET incarnation=? WHERE scope=?', [
      f.bundle.id,
      'presence-status:' + user,
    ]);
    await edge.execute('DELETE FROM facade_owner_activation');
    await assertRejects(
      () => getPresence(edge, user),
      MatrixError,
      'presence status unavailable',
    );
    const read = () =>
      edge.query('SELECT * FROM presence WHERE user_id=?', [user]);
    const before = await read();
    await assertRejects(
      () => setPresence(edge, user, 'online', 'unreplicated'),
      MatrixError,
      'presence status unavailable',
    );
    assertEquals(await read(), before);
  } finally {
    await f.close();
  }
});

Deno.test('domain presence status: received but unapplied suffix refuses without renewing activity', async () => {
  const f = await fixture();
  try {
    const user = '@alice:logical.test';
    const home = await f.home.server(), edge = await f.edge.server();
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await setPresenceValue(edge, user, 'unavailable', {
      deviceId: 'PHONE',
      generation: 1,
    });
    const before = await getPresence(edge, user);
    await setPresence(home, user, 'online', 'awaited status');
    const records = await f.hs.export('alice', f.bundle.id);
    await f.ej.receive('home', records);
    const plans: string[] = [];
    assertEquals(
      await presenceStatusReady({
        async query(sql, values) {
          if (sql.includes(' AS pending_status')) {
            plans.push(
              ...(await edge.query('EXPLAIN QUERY PLAN ' + sql, values))
                .map((row) => String(row.detail)),
            );
          }
          return await edge.query(sql, values);
        },
      }, user),
      false,
    );
    assert(
      plans.some((line) =>
        line.includes('facade_records_pending_status') &&
        line.includes(
          '(peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence>? AND sequence<=?)',
        )
      ),
      plans.join('\n'),
    );
    await assertRejects(
      () => getPresence(edge, user),
      MatrixError,
      'presence status unavailable',
    );
    await f.toEdge(records);
    const after = await getPresence(edge, user);
    assertEquals(after.statusMsg, 'awaited status');
    assertEquals(after.presence, before.presence);
    assertEquals(after.lastActiveMs, before.lastActiveMs);
  } finally {
    await f.close();
  }
});

Deno.test('presence proof withdraws the published status and hides intermediate applied facts', async function presenceProofPublication() {
  const f = await fixture();
  try {
    const user = '@alice:logical.test';
    const home = await f.home.server(), edge = await f.edge.server();
    await setPresence(home, user, 'offline', 'visible');
    const bootstrap = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(bootstrap);
    const before = await getPresence(edge, user);
    assertEquals(before.statusMsg, 'visible');

    await setPresence(home, user, 'offline', 'intermediate');
    await f.hs.export('alice', f.bundle.id);
    await setPresence(home, user, 'offline', 'ready');
    const suffix = (await f.hs.export('alice', f.bundle.id)).filter((record) =>
      record.sequence > bootstrap.at(-1)!.sequence
    );
    assertEquals(suffix.length, 2);
    const [first, last] = suffix;
    await f.ej.receive('home', suffix);
    const captured = await edge.tx((conn) => capturePresence(conn, user, edge));
    const hidden = captured.rows.get(user)!;
    assertEquals(hidden.statusMsg, null);
    assert(
      hidden.seq > before.seq,
      'incremental sync must deliver the withdrawal',
    );
    const repeated = await edge.tx((conn) => capturePresence(conn, user, edge));
    assertEquals(repeated.rows.get(user), hidden);

    const statuses: (string | null)[] = [];
    const stop = onEphemeral(function recordPresence(db, change) {
      if (
        db.path === edge.path && change.kind === 'presence' &&
        change.userId === user
      ) {
        statuses.push(change.row.statusMsg);
      }
    });
    try {
      await f.es.apply(f.ej, first);
      assert(!statuses.includes('intermediate'));
      await f.es.apply(f.ej, last);
      assertEquals(statuses.at(-1), 'ready');
      assertEquals((await getPresence(edge, user)).statusMsg, 'ready');

      const declaration = (await f.hs.bootstrap('alice', f.bundle.id)).at(-1)!;
      assertEquals(declaration.sequence, last.sequence + 1);
      await setPresence(home, user, 'offline', 'after declaration');
      const successor = (await f.hs.export('alice', f.bundle.id)).at(-1)!;
      await f.ej.receive('home', [declaration, successor]);
      statuses.length = 0;
      assert(await f.es.apply(f.ej, declaration));
      assertEquals(statuses, [null]);
      assert(await f.es.apply(f.ej, successor));
      assertEquals(statuses, [null, 'after declaration']);
    } finally {
      stop();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain status suffix exports late foreign dependencies before local successors', async () => {
  const f = await fixture();
  try {
    const user = '@alice:logical.test';
    const home = await f.home.server();
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    const { operation: prior } = await home.tx((tx) =>
      writeRegister(
        tx,
        { source: 'zz_other_edge', incarnation: 'retained-enrollment' },
        JSON.stringify(['presence-status', 'alice']),
        'presence-status',
        JSON.stringify({ user, status: 'foreign' }),
      )
    );
    await setPresence(home, user, 'online', 'successor');
    const records = (await f.hs.export('alice', f.bundle.id)).filter((record) =>
      (record.payload as { body: DomainOperation }).body.operation.kind ===
        'presence-status'
    );
    const bodies = records.map((record) =>
      (record.payload as { body: DomainOperation }).body
    );
    const priorIndex = bodies.findIndex((body) =>
      body.operation.operationId === prior.operationId
    );
    const nextIndex = bodies.findIndex((body) =>
      JSON.parse(body.operation.payload).status === 'successor'
    );
    assert(priorIndex >= 0 && nextIndex > priorIndex);
    assertEquals(bodies[priorIndex].kind, 'domain-history');
    await f.toEdge(records);
    assertEquals(
      (await getPresence(await f.edge.server(), user)).statusMsg,
      'successor',
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain status suffix cannot advance the applied cut without authentic causal history', async () => {
  const f = await fixture();
  try {
    const user = '@alice:logical.test';
    const home = await f.home.server(), edge = await f.edge.server();
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    const { operation: prior } = await home.tx((tx) =>
      writeRegister(
        tx,
        { source: 'other_edge', incarnation: 'retained-enrollment' },
        JSON.stringify(['presence-status', 'alice']),
        'presence-status',
        JSON.stringify({ user, status: 'foreign' }),
      )
    );
    await setPresence(home, user, 'online', 'successor');
    const successor = (await f.hs.export('alice', f.bundle.id)).find(
      (record) => {
        const { operation } =
          (record.payload as { body: DomainOperation }).body;
        return operation.kind === 'presence-status' &&
          JSON.parse(operation.payload).status === 'successor';
      },
    )!;
    const before = await f.ej.heads('home', 'in', successor);
    // Exercise a signed old publisher which put the successor in the next
    // slot instead of sending the required history first.
    const { hash: _hash, ...body } = {
      ...successor,
      sequence: before.received.sequence + 1,
      previous: before.received.hash,
    };
    const record = { ...body, hash: recordHash(body) };
    await f.ej.receive('home', [record]);
    await assertRejects(
      () => f.es.apply(f.ej, record),
      LinkError,
      'presence status awaits causal history',
    );
    assertEquals(
      (await f.ej.heads('home', 'in', record)).applied,
      before.applied,
    );
    assertEquals(
      (await edge.tx((conn) => readRegister(conn, prior.semanticKey))).pending,
      [],
    );
    // Stand in for the independently restored original fact and retry the
    // same journal record, without changing the pending receipt hash.
    await edge.tx((conn) => importRegisterOperation(conn, prior));
    assertEquals(await f.es.apply(f.ej, record), true);
    assertEquals((await getPresence(edge, user)).statusMsg, 'successor');
  } finally {
    await f.close();
  }
});

Deno.test('domain bootstrap waits for its retained auth dependency without an identity rejection', async () => {
  const f = await fixture(false);
  try {
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    assert(records.length > 0);
    await f.ej.receive('home', records);
    const refusal = await assertRejects(
      () => f.es.apply(f.ej, records[0]),
      LinkError,
      'account not selected',
    );
    assertEquals(refusal.code, 'LINK_UNAVAILABLE');
    assertEquals(
      (await f.ej.heads('home', 'in', records[0])).applied.sequence,
      0,
    );
    await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(
      f.ej,
      f.auth,
    );
    for (const record of records) assert(await f.es.apply(f.ej, record));
    assertEquals(
      (await f.ej.heads('home', 'in', records[0])).applied.sequence,
      records.at(-1)!.sequence,
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain schedules: signed inventory and suffix retain account-wide replicas without executable jobs', async () => {
  const f = await fixture();
  try {
    const event = {
      id: 'legacy-home-schedule',
      localpart: 'alice',
      roomId: '!not-held:logical.test',
      type: 'm.room.encrypted',
      stateKey: '',
      content: { ciphertext: 'original' },
      delay: 60000,
      since: 1000,
      due: 61000,
      roomPos: 999999,
      stateEvent: '$source-state',
      phase: 'pending',
    };
    await f.ht.tx((tx) =>
      tx.delayedEvents.add({
        ...event,
        id: 'bob-private-schedule',
        localpart: 'bob',
        content: { ciphertext: 'unselected-bob-secret' },
      }, 10)
    );
    // An existing standalone schedule has no semantic fact until enrollment.
    const homeDb = await f.home.tenant('logical.test');
    for (const id of ['quarantined-legacy', event.id]) {
      await homeDb.execute(
        'INSERT INTO delayed_events(id,localpart,room_id,type,state_key,content,delay_ms,since_ms,due_ms,room_pos,state_event) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        [
          id,
          event.localpart,
          event.roomId,
          event.type,
          event.stateKey,
          JSON.stringify(event.content),
          event.delay,
          event.since,
          event.due,
          event.roomPos,
          event.stateEvent,
        ],
      );
      if (id === 'quarantined-legacy') await homeDb.tx(sanitizeRestoredTenant);
    }
    // The same account may contain a restored factless legacy schedule. It is
    // private quarantine evidence, not permission to reconstruct source history.
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    assertEquals(
      await homeDb.query(
        "SELECT phase FROM delayed_events WHERE id='quarantined-legacy'",
      ),
      [{ phase: 'quarantined' }],
    );
    const body =
      (records.at(-1)!.payload as { body: Record<string, unknown> }).body;
    assertEquals(
      (body.schedules as unknown[])?.length,
      1,
      'missing schedule inventory',
    );
    assert(!JSON.stringify(records).includes('unselected-bob-secret'));
    await f.toEdge(records);
    const worker = new DelayedEvents({ tenant: f.et, store: f.edge });
    try {
      const listed = await worker.list('@alice:logical.test');
      assertEquals('delayed_events' in listed ? listed.delayed_events : [], [{
        delay_id: event.id,
        room_id: event.roomId,
        type: event.type,
        state_key: '',
        content: event.content,
        delay_ms: event.delay,
        delayed_since_ts: event.since,
        delay: event.delay,
        running_since: event.since,
      }]);
      const ed = await f.edge.tenant('logical.test');
      assertEquals(await ed.query('SELECT * FROM delayed_events'), []);
      assertEquals(await ed.query('SELECT * FROM delayed_event_receipts'), []);
      assertEquals(await f.et.tx((tx) => tx.delayedEvents.due(999999)), []);
      assertEquals(await f.es.export('alice'), []);
      await assertRejects(
        () => worker.list('@alice:logical.test', event.id),
        MatrixError,
        'operation owner unavailable',
      );
      await assertRejects(
        () => worker.action(event.id, 'cancel'),
        MatrixError,
        'operation owner unavailable',
      );
      await f.ht.tx((tx) => tx.delayedEvents.action(event.id, 'cancel', 2000));
      await f.toEdge(await f.hs.export('alice', f.bundle.id));
      assertEquals(await worker.list('@alice:logical.test'), {
        delayed_events: [],
      });
      const homeFacts = await f.ht.tx((tx) =>
        tx.delayedEvents.operations('alice')
      );
      assertEquals(
        (await ed.query(
          "SELECT operation_id FROM domain_operations WHERE kind='delayed-event'",
        )).length,
        homeFacts.length,
      );
      const edgeId = await f.et.tx((tx) => tx.delayedEvents.newId());
      await f.et.tx((tx) => tx.delayedEvents.add({ ...event, id: edgeId }, 10));
      const reverse = await f.es.export('alice');
      assertEquals(reverse.length, 1);
      for (const record of reverse) {
        await f.hj.receive('edge_a', [record]);
        await f.hs.apply(f.hj, record, f.bundle.id);
      }
      const homeWorker = new DelayedEvents({ tenant: f.ht, store: f.home });
      try {
        const homeList = await homeWorker.list('@alice:logical.test');
        assertEquals(
          'delayed_events' in homeList
            ? homeList.delayed_events.map((e) => e.delay_id)
            : [],
          // Quarantined local evidence stays listed, like any restored row.
          ['quarantined-legacy', edgeId],
        );
        await assertRejects(
          () => homeWorker.action(edgeId, 'send'),
          MatrixError,
          'operation owner unavailable',
        );
      } finally {
        await homeWorker.stop();
      }
      assertEquals(
        await homeDb.query('SELECT id FROM delayed_events WHERE localpart=?', [
          'alice',
        ]),
        [{ id: 'quarantined-legacy' }],
      );
      const homeExport = await f.hs.export('alice', f.bundle.id);
      assert(
        homeExport.every((r) =>
          (r.payload as { body: DomainOperation }).body.operation.source ===
            'home'
        ),
      );
      await f.et.tx((tx) => tx.delayedEvents.remove(edgeId));
      for (const record of await f.es.export('alice')) {
        await f.hj.receive('edge_a', [record]);
        await f.hs.apply(f.hj, record, f.bundle.id);
      }
      // Home can attest the receiver's retained originals during bootstrap;
      // replay must not rebase them or recreate a local executable schedule.
      await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
      const edgeFacts = await f.et.tx((tx) =>
        tx.delayedEvents.operations('alice')
      );
      await f.edge.close();
      const cold = await f.open('edge');
      try {
        const node = await loadNode(
          await cold.server(),
          'logical.test',
          'edge_a',
        );
        const pairings = new Pairings(
          await cold.server(),
          node.signer(),
          node.publicKey,
          'b'.repeat(64),
          node,
        );
        const tenant = await enrolledTenant(
          cold,
          pairings,
          'logical.test',
          'edge_a',
        );
        const restarted = new DelayedEvents({ tenant, store: cold });
        try {
          assertEquals(await restarted.list('@alice:logical.test'), {
            delayed_events: [],
          });
          assertEquals(
            await tenant.tx((tx) => tx.delayedEvents.operations('alice')),
            edgeFacts,
          );
          assertEquals(await tenant.tx((tx) => tx.delayedEvents.next()), null);
        } finally {
          await restarted.stop();
        }
      } finally {
        await cold.close();
      }
    } finally {
      await worker.stop();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain schedules: absent inventory differs from an explicit empty inventory', async (t) => {
  for (const present of [false, true]) {
    await t.step(String(present), async () => {
      const f = await fixture();
      try {
        const records = structuredClone(
          await f.hs.bootstrap('alice', f.bundle.id),
        );
        const last = records.at(-1)!;
        const payload = last.payload as {
          body: DomainBootstrap & { schedules?: unknown[] };
          signature: string;
        };
        if (present) {
          payload.body.schedules = [];
        } else delete payload.body.schedules;
        payload.signature = await f.ht.signer().sign(
          canonicalJson(payload.body),
        );
        last.operationId = 'domain-bootstrap:' +
          createHash('sha256').update(canonicalJson(payload.body)).digest(
            'hex',
          );
        const { hash: _, ...unsigned } = last;
        last.hash = recordHash(unsigned);
        await f.toEdge(records);
        assertEquals(
          (await (await f.edge.server()).query(
            "SELECT ready FROM facade_scopes WHERE scope='schedules:@alice:logical.test'",
          ))[0]?.ready,
          present ? 1 : 0,
        );
        const authority = new FacadeAuth(
          await f.edge.server(),
          f.fp,
          f.node,
          new AuthLinkHealth({ notify: 'poll', pollseconds: 5 }),
          {
            replicatecredentials: true,
            allowstaleauth: true,
            authmaxstalehours: 0,
          },
        );
        const tenant = await enrolledTenant(
          f.edge,
          f.fp,
          'logical.test',
          'edge_a',
          authority,
        );
        const worker = new DelayedEvents({ tenant, store: f.edge });
        try {
          if (present) {
            assertEquals(await worker.list('@alice:logical.test'), {
              delayed_events: [],
            });
          } else {await assertRejects(
              () => worker.list('@alice:logical.test'),
              MatrixError,
              'domain snapshot unavailable',
            );}
        } finally {
          await worker.stop();
        }
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('domain notifications: signed selected-account inventory and suffix preserve originals without dispatch across reopen', async () => {
  const f = await fixture();
  try {
    const home = await f.home.server(), edge = await f.edge.server();
    for (const [db, seq] of [[home, 5], [edge, 71]] as const) {
      await db.execute(
        "INSERT INTO event_index(event,room,pos,standing,grounding,seq) VALUES('$saved','!saved:logical.test',1,'accepted','grounded',?)",
        [seq],
      );
    }
    await home.tx((conn) =>
      applyPushPublication(conn, '!saved:logical.test', '$saved', 5, 1, {
        sender: '@sender:logical.test',
        decisions: ['alice', 'bob'].map((name) => ({
          tenant: 'logical.test',
          user: '@' + name + ':logical.test',
          ruleRevision: 7,
          ignoreRevision: 3,
          decision: {
            kind: 'underride',
            ruleId: 'saved-rule',
            notify: true,
            actions: ['notify'],
            highlight: false,
            tweaks: {},
          },
        })),
      }, 1000)
    );
    const [original] = await home.tx((conn) =>
      notificationOperations(conn, '@alice:logical.test')
    );
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    const payload = records.at(-1)!.payload as {
      body: { notifications?: unknown[] };
    };
    assertEquals(
      payload.body.notifications?.length,
      1,
      'missing notification inventory',
    );
    assertEquals(JSON.stringify(records).includes('@bob:logical.test'), false);
    let wakes = 0;
    const off = onEventStream((path) => {
      if (path === edge.path) wakes++;
    });
    try {
      await f.toEdge(records);
    } finally {
      off();
    }
    assert(
      wakes > 0,
      'saved notification import did not wake its local consumers',
    );
    assertEquals(
      await edge.tx((conn) =>
        notificationOperations(conn, '@alice:logical.test')
      ),
      [original],
    );
    assertEquals(
      await edge.query(
        'SELECT event_seq,actions,created_ms FROM notifications',
      ),
      [{ event_seq: 71, actions: '["notify"]', created_ms: 1000 }],
    );
    assertEquals(await edge.query('SELECT * FROM push_delivery'), []);
    assertEquals(await edge.query('SELECT * FROM push_badges'), []);
    assertEquals(
      (await edge.query(
        "SELECT ready FROM facade_scopes WHERE scope='notifications:@alice:logical.test'",
      ))[0]?.ready,
      1,
    );
    // A second saved decision uses the same signed account stream, not another
    // bootstrap or foreign count/position. Missing event evidence stays pending.
    await home.tx((conn) =>
      applyPushPublication(conn, '!saved:logical.test', '$later', 6, 2, {
        sender: '@sender:logical.test',
        decisions: [{
          tenant: 'logical.test',
          user: '@alice:logical.test',
          ruleRevision: 8,
          ignoreRevision: 3,
          decision: null,
        }],
      }, 2000)
    );
    await f.toEdge(await f.hs.export('alice', f.bundle.id));
    assertEquals(
      (await edge.tx((conn) =>
        notificationOperations(conn, '@alice:logical.test')
      )).length,
      2,
    );
    await edge.tx((conn) =>
      applyPushPublication(conn, '!saved:logical.test', '$saved', 71, 1, {
        sender: '@sender:logical.test',
        decisions: [{
          tenant: 'logical.test',
          user: '@alice:logical.test',
          ruleRevision: 9,
          ignoreRevision: 3,
          decision: null,
        }],
      }, 3000)
    );
    const homeExports = await f.hs.export('alice', f.bundle.id);
    for (const record of await f.es.export('alice')) {
      await f.hj.receive(f.node.node, [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    assertEquals(
      await f.hs.export('alice', f.bundle.id),
      homeExports,
      'import authored an echo',
    );
    assertEquals(
      (await home.query('SELECT actions FROM notifications'))[0].actions,
      '["notify"]',
    );
    assertEquals(await edge.query('SELECT * FROM notifications'), []);
    assertEquals(
      (await home.tx((conn) =>
        notificationOperations(conn, '@alice:logical.test')
      )).length,
      3,
    );
    await f.edge.close();
    const reopened = await f.open('edge');
    try {
      const cold = await reopened.server();
      assertEquals(
        (await cold.tx((conn) =>
          notificationOperations(conn, '@alice:logical.test')
        )).length,
        3,
      );
      assertEquals(
        (await cold.query('SELECT unread FROM notification_counts'))[0].unread,
        0,
      );
      assertEquals(await cold.query('SELECT * FROM push_delivery'), []);
      assertEquals(await cold.query('SELECT * FROM push_badges'), []);
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain notifications: absent signed inventory is not an explicit empty inventory', async (t) => {
  for (const present of [false, true]) {
    await t.step(String(present), async () => {
      const f = await fixture();
      try {
        const records = structuredClone(
          await f.hs.bootstrap('alice', f.bundle.id),
        );
        const last = records.at(-1)!;
        const payload = last.payload as {
          body: DomainBootstrap & { notifications?: unknown[] };
          signature: string;
        };
        if (present) payload.body.notifications = [];
        else delete payload.body.notifications;
        payload.signature = await f.ht.signer().sign(
          canonicalJson(payload.body),
        );
        last.operationId = 'domain-bootstrap:' +
          createHash('sha256').update(canonicalJson(payload.body)).digest(
            'hex',
          );
        const { hash: _, ...unsigned } = last;
        last.hash = recordHash(unsigned);
        await f.toEdge(records);
        assertEquals(
          (await (await f.edge.server()).query(
            "SELECT ready FROM facade_scopes WHERE scope='notifications:@alice:logical.test'",
          ))[0]?.ready,
          present ? 1 : 0,
        );
        const authority = new FacadeAuth(
          await f.edge.server(),
          f.fp,
          f.node,
          new AuthLinkHealth({ notify: 'poll', pollseconds: 5 }),
          {
            replicatecredentials: true,
            allowstaleauth: true,
            authmaxstalehours: 0,
          },
        );
        const tenant = await enrolledTenant(
          f.edge,
          f.fp,
          'logical.test',
          'edge_a',
          authority,
        );
        const admit = () =>
          tenant.tx((tx) =>
            tx.ingress.check({
              kind: 'domain',
              localpart: 'alice',
              feature: 'notifications',
            })
          );
        if (present) await admit();
        else {await assertRejects(
            admit,
            MatrixError,
            'domain snapshot unavailable',
          );}
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('domain pushers: append=false reaches home and affected selected accounts without disclosing unselected registrations', async () => {
  const f = await fixture();
  try {
    await f.ht.tx((tx) => tx.users.insert('charlie', 'Charlie'));
    const input = {
      app_id: 'shared-app',
      pushkey: 'shared-key',
      kind: 'http',
      app_display_name: 'App',
      device_display_name: 'Home',
      lang: 'en',
      append: true,
      data: { url: 'https://push.test/_matrix/push/v1/notify' },
    };
    for (const user of ['alice', 'bob', 'charlie']) {
      await setPusher(f.ht, user, await issueToken(f.ht, user, 'HOME'), {
        ...input,
        device_display_name: user + '-private-registration',
      });
    }
    const token = await issueToken(f.et, 'alice', 'EDGE_PUSH');
    await setPusher(f.et, 'alice', token, { ...input, append: false });
    assertEquals((await listPushers(f.ht, 'bob')).length, 1, 'partition delay');
    const hd = await f.home.tenant('logical.test');
    const ed = await f.edge.tenant('logical.test');
    const session = await ed.tx((conn) =>
      captureSessionAuthority(conn, 'alice')
    );
    await hd.tx((conn) => installSessionAuthority(conn, 'alice', session));
    const reverse = await f.es.export('alice');
    for (const record of reverse) {
      await f.hj.receive(f.node.node, [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    assertEquals(
      (await listPushers(f.ht, 'alice')).length,
      1,
      'same-account exemption',
    );
    assertEquals(
      await listPushers(f.ht, 'bob'),
      [],
      'unseen Bob pusher survived home application',
    );
    assertEquals(await listPushers(f.ht, 'charlie'), []);
    const aliceRecords = await f.hs.export('alice', f.bundle.id);
    assertEquals(
      JSON.stringify(aliceRecords).includes('bob-private-registration'),
      false,
    );
    assertEquals(
      JSON.stringify(aliceRecords).includes('charlie-private-registration'),
      false,
    );
    const pendingSelection = await assertRejects(
      () => f.hs.export('bob', f.bundle.id),
      LinkError,
      'account not selected: awaiting home auth export',
    );
    assertEquals(pendingSelection.code, 'LINK_UNAVAILABLE');
    assertEquals(pendingSelection.status, 503);
    const auth = await exportAccountAuth(
      f.home,
      f.ht,
      f.hp,
      f.bundle.id,
      'bob',
      false,
    );
    await f.ej.receive('home', [auth]);
    await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(f.ej, auth);
    const records = await f.hs.bootstrap('bob', f.bundle.id);
    assertEquals(
      JSON.stringify(records).includes('charlie-private-registration'),
      false,
    );
    await f.toEdge(records);
    assertEquals(await listPushers(f.et, 'bob'), []);
    assertEquals(
      await ed.query("SELECT * FROM users WHERE localpart='charlie'"),
      [],
    );
    assertEquals(
      await ed.query(
        "SELECT * FROM domain_operations WHERE json_extract(semantic_key,'$[1]')='charlie'",
      ),
      [],
    );
    assertEquals(
      (await ed.query(
        "SELECT * FROM domain_operations WHERE kind='pusher' AND json_extract(semantic_key,'$[1]')='bob' AND payload_json='null'",
      )).length,
      1,
    );
    assertEquals(
      await ed.query("SELECT * FROM pushers WHERE localpart='bob'"),
      [],
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain pushers: signed inventory retains registration and deletion without executable targets', async () => {
  const f = await fixture();
  try {
    const token = await issueToken(f.ht, 'alice', 'PUSH_IMPORT');
    const pusher = {
      app_id: 'import-app',
      pushkey: 'import-key',
      kind: 'http',
      app_display_name: 'App',
      device_display_name: 'Home',
      lang: 'en',
      data: { url: 'https://push.test/_matrix/push/v1/notify' },
    };
    await setPusher(f.ht, 'alice', token, pusher);
    const auth = await exportAccountAuth(
      f.home,
      f.ht,
      f.hp,
      f.bundle.id,
      'alice',
      false,
    );
    await f.ej.receive('home', [auth]);
    await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(f.ej, auth);
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    const baseline = records.at(-1)!.payload as {
      body: { pushers?: unknown[]; pusherChoices?: unknown[] };
    };
    assertEquals(
      baseline.body.pushers?.length,
      1,
      'signed bootstrap omits pusher inventory',
    );
    assertEquals(
      baseline.body.pusherChoices?.length,
      1,
      'signed bootstrap omits pusher choice inventory',
    );
    await f.toEdge(records);
    const ed = await f.edge.tenant('logical.test');
    const [put] = await ed.query(
      "SELECT * FROM domain_operations WHERE kind='pusher'",
    );
    assert(put, 'signed import lost protected recovery fact');
    assert(
      !String(put.payload_json).includes(token),
      'bearer leaked into recovery fact',
    );
    assertEquals(await ed.query('SELECT * FROM pushers'), []);
    assertEquals(await ed.query('SELECT * FROM pusher_changes'), []);
    assertEquals((await listPushers(f.et, 'alice'))[0]?.app_id, 'import-app');
    await projectTenant(f.edge, 'logical.test');
    assertEquals(
      await (await f.edge.server()).query('SELECT * FROM push_targets'),
      [],
    );
    assertEquals(
      (await (await f.edge.server()).query(
        "SELECT ready FROM facade_scopes WHERE scope='pushers:@alice:logical.test'",
      ))[0]?.ready,
      1,
    );
    await setPusher(f.ht, 'alice', token, { ...pusher, kind: null });
    await f.toEdge(await f.hs.export('alice', f.bundle.id));
    assertEquals(await listPushers(f.et, 'alice'), []);
    assertEquals(
      (await ed.query("SELECT * FROM domain_operations WHERE kind='pusher'"))
        .length,
      2,
    );
    assertEquals(await ed.query('SELECT * FROM pushers'), []);
    await f.edge.close();
    const reopened = await f.open('edge');
    try {
      const cold = await reopened.tenant('logical.test');
      assertEquals(
        (await cold.query(
          "SELECT * FROM domain_operations WHERE kind='pusher'",
        )).length,
        2,
      );
      assertEquals(await cold.query('SELECT * FROM pushers'), []);
      assertEquals(
        await (await reopened.server()).query('SELECT * FROM push_targets'),
        [],
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain pushers: old signed bootstrap leaves an empty inventory unready', async () => {
  const f = await fixture();
  try {
    const records = structuredClone(await f.hs.bootstrap('alice', f.bundle.id));
    const last = records.at(-1)!;
    const payload = last.payload as {
      body: DomainBootstrap & { pushers?: unknown };
      signature: string;
    };
    delete payload.body.pushers;
    payload.signature = await f.ht.signer().sign(canonicalJson(payload.body));
    last.operationId = 'domain-bootstrap:' +
      createHash('sha256').update(canonicalJson(payload.body)).digest('hex');
    last.hash = recordHash({
      source: last.source,
      incarnation: last.incarnation,
      stream: last.stream,
      sequence: last.sequence,
      type: last.type,
      version: last.version,
      operationId: last.operationId,
      previous: last.previous,
      payload: last.payload,
    });
    await f.toEdge(records);
    const db = await f.edge.server();
    assertEquals(
      (await db.query(
        "SELECT ready FROM facade_scopes WHERE scope='pushers:@alice:logical.test'",
      ))[0]?.ready,
      0,
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain pushers: pusher-only signed inventory cannot enable retained public reads', async () => {
  const f = await fixture();
  try {
    const records = structuredClone(await f.hs.bootstrap('alice', f.bundle.id));
    const last = records.at(-1)!;
    const payload = last.payload as {
      body: DomainBootstrap & { pusherChoices?: unknown };
      signature: string;
    };
    delete payload.body.pusherChoices;
    payload.signature = await f.ht.signer().sign(canonicalJson(payload.body));
    last.operationId = 'domain-bootstrap:' +
      createHash('sha256').update(canonicalJson(payload.body)).digest('hex');
    const { hash: _, ...unsigned } = last;
    last.hash = recordHash(unsigned);
    await f.toEdge(records);
    assertEquals(
      (await (await f.edge.server()).query(
        "SELECT ready FROM facade_scopes WHERE scope='pushers:@alice:logical.test'",
      ))[0]?.ready,
      0,
    );
    const authority = new FacadeAuth(
      await f.edge.server(),
      f.fp,
      f.node,
      new AuthLinkHealth({ notify: 'poll', pollseconds: 5 }),
      {
        replicatecredentials: true,
        allowstaleauth: true,
        authmaxstalehours: 0,
      },
    );
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      authority,
    );
    await assertRejects(
      () => listPushers(tenant, 'alice'),
      MatrixError,
      'domain snapshot unavailable',
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain pushers: a signed pending removal cannot prove complete inventory before its causal history arrives', async () => {
  const f = await fixture();
  try {
    const hd = await f.home.tenant('logical.test');
    const [identity] = await hd.query(
      'SELECT node,incarnation FROM tenant_authority',
    );
    const source = {
      source: String(identity.node),
      incarnation: String(identity.incarnation),
    };
    const key = JSON.stringify([
      'pusher',
      'alice',
      'app',
      'key',
      crypto.randomUUID(),
    ]);
    const first = await hd.tx((conn) =>
      writeRegister(conn, source, key, 'pusher', 'null')
    );
    await hd.tx((conn) => writeRegister(conn, source, key, 'pusher', 'null'));
    // Missing retained source history, not a skipped link hash-chain record.
    await hd.execute('DELETE FROM domain_operations WHERE operation_id=?', [
      first.operation.operationId,
    ]);
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(records.slice(0, -1));
    const baseline = records.at(-1)!;
    await f.ej.receive('home', [baseline]);
    await assertRejects(
      () => f.es.apply(f.ej, baseline),
      LinkError,
      'awaits causal history',
    );
    assertEquals(
      await (await f.edge.server()).query(
        "SELECT * FROM facade_scopes WHERE scope='pushers:@alice:logical.test' AND ready=1",
      ),
      [],
    );
    await f.et.tx((tx) => tx.pushers.import(first.operation));
    await f.es.apply(f.ej, baseline);
    assertEquals(
      (await (await f.edge.server()).query(
        "SELECT ready FROM facade_scopes WHERE scope='pushers:@alice:logical.test'",
      ))[0]?.ready,
      1,
    );
    assertEquals(
      await (await f.edge.tenant('logical.test')).query(
        'SELECT * FROM pushers',
      ),
      [],
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade pusher authority: registration and background delivery stay at the session issuer', async (t) => {
  for (
    const mode of [
      'native registration',
      'native row upsert',
      'background sender',
    ]
  ) {
    await t.step(mode, async () => {
      const f = await fixture();
      try {
        const token = await issueToken(f.ht, 'alice', 'HOME_PUSH');
        const pusher = {
          app_id: 'app',
          pushkey: 'key',
          kind: 'http',
          app_display_name: 'App',
          device_display_name: 'Home',
          lang: 'en',
          data: { url: 'https://push.test/_matrix/push/v1/notify' },
        };
        await setPusher(f.ht, 'alice', token, pusher);
        const auth = await exportAccountAuth(
          f.home,
          f.ht,
          f.hp,
          f.bundle.id,
          'alice',
          false,
        );
        await f.ej.receive('home', [auth]);
        await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(
          f.ej,
          auth,
        );
        const ed = await f.edge.tenant('logical.test'),
          hd = await f.home.tenant('logical.test');
        if (mode === 'native registration') {
          await assertRejects(
            () => setPusher(f.et, 'alice', token, pusher),
            MatrixError,
            'operation owner unavailable',
          );
          assertEquals(await ed.query('SELECT * FROM pushers'), []);
          assertEquals(await ed.query('SELECT * FROM pusher_changes'), []);
        } else if (mode === 'native row upsert') {
          const hash = await hashToken(token);
          await assertRejects(
            () => ed.tx((tx) => upsertPusherRow(tx, 'alice', pusher, hash)),
            MatrixError,
            'operation owner unavailable',
          );
          assertEquals(await ed.query('SELECT * FROM pushers'), []);
        } else {
          // Pre-existing protected replica state must never become sender authority.
          const [row] = await hd.query('SELECT * FROM pushers');
          const columns = Object.keys(row);
          await ed.tx(async (tx) => {
            await tx.execute(
              'INSERT INTO pushers(' + columns.join(',') + ') VALUES(' +
                columns.map(() => '?').join(',') + ')',
              columns.map((key) => row[key]),
            );
            await recordPusherChange(tx, row, false);
          });
          const sent = { home: 0, edge: 0 };
          for (const side of ['home', 'edge'] as const) {
            const store = f[side], tenant = side === 'home' ? f.ht : f.et;
            await projectTenant(store, 'logical.test');
            await (await store.server()).tx((tx) =>
              queueBadge(tx, '@alice:logical.test')
            );
            const sender = await startPushSender({
              store,
              tenant,
              automatic: false,
              send: () => {
                sent[side]++;
                return Promise.resolve([]);
              },
            });
            try {
              await sender.tick();
            } finally {
              await sender.stop();
            }
          }
          assertEquals(
            sent.home,
            1,
            'issuer did not send its own registration',
          );
          assertEquals(
            sent.edge,
            0,
            'replica independently sent the same registration',
          );
        }
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('facade forget: F2 directory import preserves receiver purgeability and local-only rooms', async () => {
  const f = await fixture();
  try {
    const db = await f.edge.server();
    await db.execute(
      'INSERT INTO directory(room_id,purgeable_ms) VALUES(?,NULL),(?,NULL)',
      ['!active:logical.test', '!local:logical.test'],
    );
    await db.tx((tx) =>
      installDirectoryFacts(tx, {
        aliases: [],
        publication: [{
          roomId: '!active:logical.test',
          visibility: 'public',
          purgeable: 123,
        }],
        forgotten: [],
      }, 'logical.test')
    );
    assertEquals(
      await db.query(
        'SELECT room_id,purgeable_ms FROM directory ORDER BY room_id',
      ),
      [
        { room_id: '!active:logical.test', purgeable_ms: null },
        { room_id: '!local:logical.test', purgeable_ms: null },
      ],
    );
    assertEquals(
      (await db.query('SELECT visibility FROM visibility WHERE room_id=?', [
        '!active:logical.test',
      ]))[0].visibility,
      'public',
    );
    // The pre-F2 snapshot contract is unchanged.
    await db.execute('DELETE FROM facade_owner_activation');
    await db.tx((tx) =>
      installDirectoryFacts(tx, {
        aliases: [],
        publication: [{
          roomId: '!active:logical.test',
          visibility: 'private',
          purgeable: 456,
        }],
        forgotten: [],
      }, 'logical.test')
    );
    assertEquals(await db.query('SELECT room_id,purgeable_ms FROM directory'), [
      { room_id: '!active:logical.test', purgeable_ms: 456 },
    ]);
  } finally {
    await f.close();
  }
});

Deno.test('facade forget: imported join projection clears purgeability without clearing concurrent intent', async () => {
  const f = await fixture();
  try {
    const db = await f.edge.server();
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    const received = await makeFakeRoom({
      roomId: '!imported-forget:logical.test',
      creator: '@alice:logical.test',
      server: await makeRemoteServer('logical.test'),
    });
    const events = [...received.events.values()];
    await db.execute(
      "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'leave',?,1)",
      ['@alice:logical.test', received.roomId, '$prior-leave'],
    );
    await forget(db, received.roomId, '@alice:logical.test', 'logical.test');
    assertEquals(
      typeof (await db.query(
        'SELECT purgeable_ms FROM directory WHERE room_id=?',
        [received.roomId],
      ))[0].purgeable_ms,
      'number',
    );
    await importReplicaGenesis(f.edge, {
      roomId: received.roomId,
      roomVersion: received.version,
      self: 'logical.test',
      keys: fakeKeyResolver(received.server),
      create: events[0],
      join: events[1],
    });
    await project(f.edge, received.roomId);
    assertEquals(
      (await membershipOf(db, received.roomId, '@alice:logical.test'))!
        .membership,
      'join',
    );
    assertEquals(
      (await membershipOf(db, received.roomId, '@alice:logical.test'))!
        .forgotten,
      true,
    );
    assertEquals(
      (await db.query('SELECT purgeable_ms FROM directory WHERE room_id=?', [
        received.roomId,
      ]))[0].purgeable_ms,
      null,
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade forget: profile-style self joins do not observe a rejoin', async (t) => {
  for (const mode of ['direct local', 'prepared client', 'raw local']) {
    await t.step(mode, async () => {
      const f = await fixture();
      try {
        installJoinAdmission(f.home);
        const user = '@alice:logical.test';
        const created = await createRoom(f.home, {
          creator: '@bob:logical.test',
          preset: 'public_chat',
        }, f.ht.signer());
        const room = await openRoom(f.home, created.roomId),
          hd = await f.home.server(),
          ed = await f.edge.server();
        await joinLocal(room, user, f.ht.signer());
        await project(f.home, room.id);
        await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
        await ed.execute(
          "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'leave',?,1)",
          [user, room.id, '$other-branch-leave'],
        );
        await forget(ed, room.id, user, 'logical.test');
        for (const op of await ed.tx((tx) => forgetOperations(tx, user))) {
          await importForgetOperation(hd, op, async () => {});
        }
        assertEquals((await membershipOf(hd, room.id, user))!.forgotten, true);
        let retained: PreparedSubmission | null = null;
        const event = {
          type: 'm.room.member',
          sender: user,
          state_key: user,
          content: { membership: 'join', displayname: 'Updated profile' },
        };
        if (mode === 'raw local') {
          const pdu = await room.tx((tx) =>
            buildInTx(tx, room.id, event, f.ht.signer())
          );
          await ingestLocal(room, pdu, 'logical.test');
        } else {await sendLocal(
            room,
            event,
            f.ht.signer(),
            mode === 'prepared client'
              ? {
                lookup: () => Promise.resolve(retained),
                prepare: (pdu) =>
                  Promise.resolve(
                    retained = { eventId: String(pdu.event_id), pdu },
                  ),
                finish: async () => {},
              }
              : undefined,
          );}
        await project(f.home, room.id);
        assertEquals(
          (await membershipOf(hd, room.id, user))!.forgotten,
          true,
          'profile update cleared concurrent forget',
        );
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('facade forget: acceptance retains a same-transaction export fact', async () => {
  const f = await fixture();
  try {
    const db = await f.edge.server();
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await db.execute(
      "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'leave',?,1)",
      ['@alice:logical.test', '!forgot:logical.test', '$leave'],
    );
    await forget(
      db,
      '!forgot:logical.test',
      '@alice:logical.test',
      'logical.test',
    );
    assertEquals(
      (await db.query("SELECT * FROM domain_operations WHERE kind='forget'"))
        .length,
      1,
      'accepted forget has no durable export fact',
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade forget: invite and knock housekeeping cannot erase user intent', async () => {
  const f = await fixture();
  try {
    const db = await f.edge.server();
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await db.execute(
      "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'leave',?,1)",
      ['@alice:logical.test', '!forgot:logical.test', '$leave'],
    );
    await forget(
      db,
      '!forgot:logical.test',
      '@alice:logical.test',
      'logical.test',
    );
    await clearPurgeable(db, '!forgot:logical.test', '@alice:logical.test');
    assertEquals(
      (await db.query('SELECT * FROM forgotten')).length,
      1,
      'housekeeping erased forget without observed rejoin',
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade forget: delayed rejoin clears only admission-observed facts and converges out of order', async () => {
  const f = await fixture();
  const room = '!forgot:logical.test', user = '@alice:logical.test';
  try {
    const hd = await f.home.server(), ed = await f.edge.server();
    for (const db of [hd, ed]) {
      await db.execute(
        "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'leave',?,1)",
        [user, room, '$leave'],
      );
    }
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await forget(ed, room, user, 'logical.test');
    const before = await prepareRejoin(ed, room, user) as RejoinObservation;
    await forget(hd, room, user, 'logical.test');
    await f.toEdge(await f.hs.export('alice', f.bundle.id));
    // Its late projection observes a newer fact, but the join itself did not.
    await ed.tx((tx) =>
      projectRejoin(tx, room, '$rejoin-before', before, 'logical.test')
    );
    assertEquals((await membershipOf(ed, room, user))!.forgotten, true);
    const unresolved = await ed.tx((tx) => forgetOperations(tx, user));
    for (const op of unresolved.toReversed()) {
      await importForgetOperation(hd, op, async () => {});
    }
    assertEquals((await membershipOf(hd, room, user))!.forgotten, true);
    const after = await prepareRejoin(ed, room, user) as RejoinObservation;
    await ed.tx((tx) =>
      projectRejoin(tx, room, '$rejoin-after', after, 'logical.test')
    );
    const facts = await ed.tx((tx) => forgetOperations(tx, user));
    for (const op of facts.toReversed()) {
      await importForgetOperation(hd, op, async () => {});
    }
    assertEquals((await membershipOf(hd, room, user))!.forgotten, false);
    assertEquals((await membershipOf(ed, room, user))!.forgotten, false);
    await ed.tx((tx) =>
      projectRejoin(tx, room, '$rejoin-before', before, 'logical.test')
    );
    assertEquals(
      (await ed.tx((tx) => forgetOperations(tx, user))).length,
      facts.length,
      'replay invented a new observation',
    );
    await forget(ed, room, user, 'logical.test');
    await ed.tx((tx) =>
      installDirectoryFacts(
        tx,
        { aliases: [], publication: [], forgotten: [] },
        'logical.test',
      )
    );
    assertEquals(
      (await membershipOf(ed, room, user))!.forgotten,
      true,
      'F1 snapshot removed F2 intent',
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade forget: explicit legacy inventory repairs F1 rows and guards every membership consumer', async () => {
  const f = await fixture();
  const room = '!forgot:logical.test', user = '@alice:logical.test';
  try {
    const hd = await f.home.server(), ed = await f.edge.server();
    await hd.execute('INSERT INTO forgotten(user,room) VALUES(?,?)', [
      user,
      room,
    ]);
    await ed.execute('INSERT INTO forgotten(user,room) VALUES(?,?)', [
      user,
      '!stale:logical.test',
    ]);
    await ed.execute(
      "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'leave',?,1)",
      [user, room, '$leave'],
    );
    for (
      const read of [
        () => membershipOf(ed, room, user),
        () => roomsFor(ed, user),
        () => slidingListSnapshot(ed, user),
      ]
    ) await assertRejects(read, MatrixError, 'forget snapshot unavailable');
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    assertEquals((await membershipOf(ed, room, user))!.forgotten, true);
    assertEquals(
      (await ed.query('SELECT room FROM forgotten WHERE user=?', [user])).map((
        row,
      ) => row.room),
      [room],
    );
    const source = await hd.tx((tx) => forgetOperations(tx, user));
    assertEquals(source.length, 1);
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    assertEquals(
      (await hd.tx((tx) => forgetOperations(tx, user))).length,
      1,
      'bootstrap reauthored a legacy fact',
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade forget: visibility failure rolls back the source fact and imported intent', async () => {
  const f = await fixture();
  const room = '!forgot:logical.test', user = '@alice:logical.test';
  try {
    const hd = await f.home.server(), ed = await f.edge.server();
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    for (const db of [hd, ed]) {
      await db.execute(
        "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'leave',?,1)",
        [user, room, '$leave'],
      );
    }
    await ed.exec(
      "CREATE TRIGGER forget_fail BEFORE INSERT ON forgotten BEGIN SELECT RAISE(ABORT,'forget rollback'); END",
    );
    await assertRejects(
      () => forget(ed, room, user, 'logical.test'),
      Error,
      'forget rollback',
    );
    assertEquals(await ed.tx((tx) => forgetOperations(tx, user)), []);
    await forget(hd, room, user, 'logical.test');
    const [op] = await hd.tx((tx) => forgetOperations(tx, user));
    await assertRejects(
      () => importForgetOperation(ed, op, async () => {}),
      Error,
      'forget rollback',
    );
    assertEquals(await ed.tx((tx) => forgetOperations(tx, user)), []);
    await ed.exec('DROP TRIGGER forget_fail');
    await importForgetOperation(ed, op, async () => {});
    assertEquals((await ed.query('SELECT room FROM forgotten')).length, 1);
  } finally {
    await f.close();
  }
});

for (
  const [newerForget, ingress] of [[false, 'send'], [true, 'send'], [
    false,
    'ingest',
  ], [true, 'ingest']] as const
) {
  Deno.test(`facade forget: accepted in-room invite restores only observed visibility (${ingress}, newer forget: ${newerForget})`, async () => {
    const f = await fixture();
    const user = '@alice:logical.test';
    try {
      installJoinAdmission(f.home);
      const created = await createRoom(f.home, {
        creator: '@bob:logical.test',
        preset: 'public_chat',
      }, f.ht.signer());
      const room = await openRoom(f.home, created.roomId),
        db = await f.home.server();
      await joinLocal(room, user, f.ht.signer());
      await project(f.home, room.id);
      await leaveLocal(room, user, f.ht.signer());
      await project(f.home, room.id);
      await forget(db, room.id, user, 'logical.test');
      setJoinObservation(f.home, async (roomId, userId) => {
        const captured = await prepareRejoin(db, roomId, userId);
        if (newerForget) await forget(db, roomId, userId, 'logical.test');
        return captured;
      });
      const partial = {
        type: 'm.room.member',
        sender: '@bob:logical.test',
        state_key: user,
        content: { membership: 'invite' },
      };
      const result = ingress === 'send'
        ? await sendLocal(room, partial, f.ht.signer())
        : await ingestLocal(
          room,
          await room.tx((tx) => buildInTx(tx, room.id, partial, f.ht.signer())),
          f.ht.serverName,
        );
      assertEquals(result.standing, 'accepted');
      await project(f.home, room.id);
      assertEquals(
        (await membershipOf(db, room.id, user))!.forgotten,
        newerForget,
      );
      const operations = await db.tx((tx) => forgetOperations(tx, user));
      const count = operations.length;
      await project(f.home, room.id);
      assertEquals(
        (await db.tx((tx) => forgetOperations(tx, user))).length,
        count,
      );
      assertEquals(
        operations.some((op) =>
          JSON.parse(op.payload).eventId === result.eventId
        ),
        true,
      );
    } finally {
      await f.close();
    }
  });
}

Deno.test('facade forget: actual local join retains admission context across cold projection and idempotent retry', async () => {
  const f = await fixture();
  const user = '@alice:logical.test';
  try {
    installJoinAdmission(f.home);
    const created = await createRoom(f.home, {
      creator: '@bob:logical.test',
      preset: 'public_chat',
    }, f.ht.signer());
    const room = await openRoom(f.home, created.roomId),
      db = await f.home.server();
    await joinLocal(room, user, f.ht.signer());
    await project(f.home, room.id);
    await leaveLocal(room, user, f.ht.signer());
    await project(f.home, room.id);
    await forget(db, room.id, user, 'logical.test');
    setJoinObservation(f.home, async (roomId, userId) => {
      const captured = await prepareRejoin(db, roomId, userId);
      await forget(db, roomId, userId, 'logical.test');
      return captured;
    });
    const joined = await joinLocal(room, user, f.ht.signer());
    assertEquals(joined.created, true);
    // Explicit cold roll-forward uses room-retained context, not a fresh read.
    await f.home.close();
    const reopened = await f.open('home');
    try {
      await recoverServer(reopened);
      const server = await reopened.server(),
        retainedRoom = await openRoom(reopened, room.id);
      assertEquals(
        (await membershipOf(server, room.id, user))!.forgotten,
        true,
      );
      const count = (await server.tx((tx) =>
        forgetOperations(tx, user)
      )).length;
      assertEquals(
        (await joinLocal(retainedRoom, user, f.ht.signer())).created,
        false,
      );
      await project(reopened, room.id);
      assertEquals(
        (await server.tx((tx) => forgetOperations(tx, user))).length,
        count,
      );
      assertEquals(
        (await membershipOf(server, room.id, user))!.forgotten,
        true,
      );
      await leaveLocal(retainedRoom, user, f.ht.signer());
      await project(reopened, room.id);
      await joinLocal(retainedRoom, user, f.ht.signer());
      await project(reopened, room.id);
      assertEquals(
        (await membershipOf(server, room.id, user))!.forgotten,
        false,
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('facade forget: a stale rejoin observation is inert evidence and never blocks the room cursor', async (t) => {
  const f = await fixture();
  const user = '@alice:logical.test';
  try {
    installJoinAdmission(f.home);
    const db = await f.home.server();
    for (
      const [name, stale] of [
        ['superseded authority incarnation', 'authority'],
        ['join no longer accepted and grounded', 'standing'],
      ] as const
    ) {
      await t.step(name, async () => {
        // Each case owns its room: one wedged cursor cannot fail the other.
        const created = await createRoom(f.home, {
          creator: '@bob:logical.test',
          preset: 'public_chat',
        }, f.ht.signer());
        const room = await openRoom(f.home, created.roomId);
        setJoinObservation(
          f.home,
          (roomId, userId) => prepareRejoin(db, roomId, userId),
        );
        await joinLocal(room, user, f.ht.signer());
        await leaveLocal(room, user, f.ht.signer());
        await project(f.home, room.id);
        await forget(db, room.id, user, 'logical.test');
        const count = (await db.tx((tx) => forgetOperations(tx, user))).length;
        setJoinObservation(f.home, async (roomId, userId) => {
          const captured = await prepareRejoin(db, roomId, userId);
          return stale === 'authority'
            ? { ...captured, incarnation: 'superseded-incarnation' }
            : captured;
        });
        const joined = await joinLocal(room, user, f.ht.signer());
        if (stale === 'standing') {
          await room.tx((tx) =>
            tx.events.setStatus(joined.eventId, {
              standing: 'rejected',
              grounding: 'grounded',
              origin: null,
              received_ts: Date.now(),
            })
          );
        }
        const later = await sendLocal(room, {
          type: 'm.room.message',
          sender: '@bob:logical.test',
          content: { msgtype: 'm.text', body: 'after ' + stale },
        }, f.ht.signer());
        await project(f.home, room.id);
        assertEquals(
          await db.query('SELECT room FROM feed WHERE event=?', [
            later.eventId,
          ]),
          [{ room: room.id }],
          'stale observation blocked later room projection',
        );
        assertEquals(
          (await db.tx((tx) => forgetOperations(tx, user))).length,
          count,
          'stale observation authored a rejoin',
        );
        assertEquals(
          (await membershipOf(db, room.id, user))!.forgotten,
          true,
        );
      });
    }
  } finally {
    await f.close();
  }
});

Deno.test('facade forget: producers fence an in-flight receive of the account stream', async () => {
  const f = await fixture();
  const room = '!fenced:logical.test', user = '@alice:logical.test';
  try {
    const hd = await f.home.server(), ed = await f.edge.server();
    for (const db of [hd, ed]) {
      await db.execute(
        "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'leave',?,1)",
        [user, room, '$leave'],
      );
    }
    const bootstrap = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(bootstrap);
    await forget(hd, room, user, 'logical.test');
    const suffix = (await f.hs.export('alice', f.bundle.id)).filter((record) =>
      record.sequence > bootstrap.at(-1)!.sequence
    );
    assert(suffix.length > 0);
    const held = Promise.withResolvers<void>();
    const receiver = new Journal({
      ...ed,
      tx: async (fn, options) => {
        await held.promise;
        return await ed.tx(fn, options);
      },
    }, LINK_SUPPORTED);
    const receiving = receiver.receive('home', suffix);
    try {
      for (
        const produce of [
          () => prepareRejoin(ed, room, user),
          () => forget(ed, room, user, 'logical.test'),
        ]
      ) {
        await assertRejects(
          produce,
          MatrixError,
          'forget snapshot unavailable',
        );
      }
    } finally {
      held.resolve();
      await receiving;
    }
    assertEquals(
      await ed.query('SELECT room FROM forgotten WHERE user=?', [user]),
      [],
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade forget: prepared client membership retry retains its original observation before room commit', async () => {
  const f = await fixture();
  const user = '@alice:logical.test';
  try {
    installJoinAdmission(f.home);
    const created = await createRoom(f.home, {
      creator: '@bob:logical.test',
      preset: 'public_chat',
    }, f.ht.signer());
    const room = await openRoom(f.home, created.roomId),
      db = await f.home.server();
    await joinLocal(room, user, f.ht.signer());
    await leaveLocal(room, user, f.ht.signer());
    await project(f.home, room.id);
    await forget(db, room.id, user, 'logical.test');
    let retained: PreparedSubmission | null = null;
    const event = {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join' },
    };
    const submission = {
      lookup: () => Promise.resolve(retained),
      prepare: (
        pdu: import('#engine/pdu.ts').Pdu,
      ): Promise<PreparedSubmission> => {
        retained = { eventId: String(pdu.event_id), pdu };
        return Promise.reject(new Error('prepared interruption'));
      },
      finish: async () => {},
    };
    await assertRejects(
      () => sendLocal(room, event, f.ht.signer(), submission),
      Error,
      'prepared interruption',
    );
    await forget(db, room.id, user, 'logical.test');
    await f.home.close();
    const reopened = await f.open('home');
    try {
      installJoinAdmission(reopened);
      const replayRoom = await openRoom(reopened, room.id);
      const result = await sendLocal(
        replayRoom,
        event,
        f.ht.signer(),
        submission,
      );
      assertEquals(result.eventId, retained!.eventId);
      await project(reopened, room.id);
      assertEquals(
        (await membershipOf(await reopened.server(), room.id, user))!.forgotten,
        true,
        'retry replaced original context with a new observation',
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('facade reports: accepted submission retains an atomic immutable export fact', async () => {
  const f = await fixture();
  try {
    const db = await f.edge.server();
    await storeReport(db, {
      kind: 'user',
      reporter: '@alice:logical.test',
      userId: '@bob:logical.test',
      reason: 'private report',
    });
    const facts = await db.query(
      "SELECT * FROM domain_operations WHERE kind='report'",
    );
    assertEquals(facts.length, 1, 'accepted report has no durable export fact');
    const [row] = (await listReports(db)).reports;
    assertEquals(
      JSON.parse(String(facts[0].payload_json)).receivedMs,
      row.receivedMs,
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade reports: resolution is refused by the server owner at facade ingress', async () => {
  const f = await fixture();
  try {
    const db = await f.edge.server();
    await storeReport(db, {
      kind: 'user',
      reporter: '@alice:logical.test',
      userId: '@bob:logical.test',
      reason: '',
    });
    const error = await assertRejects(
      () => resolveReport(db, 1, 'illicit edge resolution'),
      MatrixError,
    );
    assertEquals(error.status, 503);
    assertEquals((await listReports(db)).reports[0].resolvedMs, null);
  } finally {
    await f.close();
  }
});

Deno.test('facade reports: signed append union preserves both integer-ID collisions and home resolution', async () => {
  const f = await fixture();
  try {
    const hd = await f.home.server(), ed = await f.edge.server();
    for (
      const [db, reason] of [[hd, 'home-private'], [
        ed,
        'edge-private',
      ]] as const
    ) {
      await storeReport(db, {
        kind: 'user',
        reporter: '@alice:logical.test',
        userId: '@bob:logical.test',
        reason,
      });
    }
    const home = (await listReports(hd)).reports[0],
      edge = (await listReports(ed)).reports[0];
    assertEquals(home.id, edge.id);
    assertEquals(home.reportId === edge.reportId, false);
    for (const record of await f.es.export('alice')) {
      await f.hj.receive(f.node.node, [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    const imported = (await listReports(hd)).reports.find((r) =>
      r.reportId === edge.reportId
    )!;
    assertEquals(imported.reason, 'edge-private');
    assertEquals(imported.receivedMs, edge.receivedMs);
    const resolution = await resolveReport(hd, imported.id, 'home-reviewed');
    assertEquals(
      await resolveReport(hd, imported.id, 'ignored second resolution'),
      resolution,
    );
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(records);
    await f.toEdge(records);
    const rows = (await listReports(ed)).reports;
    assertEquals(rows.length, 2);
    const observed = rows.find((r) => r.reportId === edge.reportId)!;
    assertEquals(observed.resolvedMs, resolution.resolvedMs);
    assertEquals(observed.resolution, 'home-reviewed');
    assertEquals(
      (await ed.query(
        "SELECT * FROM domain_operations WHERE kind='report-resolution'",
      )).length,
      1,
    );
    assertEquals(await ed.query('SELECT * FROM feed'), []);
    assertEquals(await ed.query('SELECT * FROM outbox'), []);
  } finally {
    await f.close();
  }
});

Deno.test('facade reports: resolution before submission, replay and protected diagnostics', async () => {
  const f = await fixture();
  try {
    const hd = await f.home.server(), ed = await f.edge.server();
    await storeReport(hd, {
      kind: 'room',
      reporter: '@alice:logical.test',
      roomId: '!held:logical.test',
      reason: 'protected',
    });
    await resolveReport(hd, 1, 'resolved before transmission');
    const facts = await hd.tx((conn) =>
      reportOperations(conn, '@alice:logical.test')
    );
    const submission = facts.find((o) => o.kind === 'report')!,
      resolution = facts.find((o) => o.kind === 'report-resolution')!;
    const check = async () => {};
    await importReportOperation(ed, resolution, check);
    assertEquals((await listReports(ed)).reports, []);
    await importReportOperation(ed, submission, check);
    await importReportOperation(ed, resolution, check);
    assertEquals(
      (await listReports(ed)).reports[0].resolution,
      'resolved before transmission',
    );
    for (
      const invalid of [{
        ...submission,
        payload: '{"reason":"PRIVATE_REPORT_MARKER",',
      }, { ...submission, semanticKey: '["report","PRIVATE_REPORT_MARKER",' }]
    ) {
      const error = await assertRejects(
        () => importReportOperation(ed, invalid, check),
        Error,
      );
      assertEquals(error.message, 'invalid report fact');
    }
    const forged = {
      ...resolution,
      source: f.node.node,
      incarnation: f.node.incarnation,
    };
    await assertRejects(
      () => importReportOperation(ed, forged, check),
      Error,
      'invalid report resolution',
    );
    assertEquals((await listReports(ed)).reports.length, 1);
  } finally {
    await f.close();
  }
});

Deno.test('facade reports: source and import roll back their facts with the owned row', async () => {
  const f = await fixture();
  try {
    const hd = await f.home.server(), ed = await f.edge.server();
    await ed.exec(
      "CREATE TRIGGER report_fail BEFORE INSERT ON reports BEGIN SELECT RAISE(ABORT,'report rollback'); END",
    );
    await assertRejects(() =>
      storeReport(ed, {
        kind: 'room',
        reporter: '@alice:logical.test',
        roomId: '!r:logical.test',
        reason: '',
      })
    );
    assertEquals(
      await ed.query("SELECT * FROM domain_operations WHERE kind='report'"),
      [],
    );
    await storeReport(hd, {
      kind: 'room',
      reporter: '@alice:logical.test',
      roomId: '!r:logical.test',
      reason: '',
    });
    const fact = (await hd.tx((conn) =>
      reportOperations(conn, '@alice:logical.test')
    ))[0];
    await assertRejects(() => importReportOperation(ed, fact, async () => {}));
    assertEquals(
      await ed.query("SELECT * FROM domain_operations WHERE kind='report'"),
      [],
    );
    await ed.exec('DROP TRIGGER report_fail');
    await importReportOperation(ed, fact, async () => {});
    assertEquals((await listReports(ed)).reports.length, 1);
  } finally {
    await f.close();
  }
});

Deno.test('facade reports: legacy home capture keeps original received and resolution cuts', async () => {
  const f = await fixture();
  try {
    const hd = await f.home.server();
    await hd.execute(
      "INSERT INTO reports(kind,reporter,user_id,reason,received_ms,resolved_ms,resolution) VALUES('user',?,?,?,?,?,?)",
      [
        '@alice:logical.test',
        '@bob:logical.test',
        'old private reason',
        10,
        20,
        'old resolution',
      ],
    );
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(records);
    const row = (await listReports(await f.edge.server())).reports[0];
    assertEquals([row.receivedMs, row.resolvedMs, row.resolution], [
      10,
      20,
      'old resolution',
    ]);
    const before = await hd.tx((conn) =>
      reportOperations(conn, '@alice:logical.test')
    );
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    assertEquals(
      await hd.tx((conn) => reportOperations(conn, '@alice:logical.test')),
      before,
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade reports: resolution export failure rolls back its local result', async () => {
  const f = await fixture();
  try {
    const db = await f.home.server();
    await storeReport(db, {
      kind: 'room',
      reporter: '@alice:logical.test',
      roomId: '!r:logical.test',
      reason: 'retained',
    });
    await db.exec(
      "CREATE TRIGGER resolution_fail BEFORE INSERT ON domain_operations WHEN NEW.kind='report-resolution' BEGIN SELECT RAISE(ABORT,'resolution rollback'); END",
    );
    await assertRejects(() => resolveReport(db, 1, 'must roll back'));
    assertEquals((await listReports(db)).reports[0].resolvedMs, null);
    assertEquals(
      await db.query(
        "SELECT * FROM domain_operations WHERE kind='report-resolution'",
      ),
      [],
    );
    await db.exec('DROP TRIGGER resolution_fail');
    assertEquals(
      (await resolveReport(db, 1, 'committed')).resolution,
      'committed',
    );
  } finally {
    await f.close();
  }
});

Deno.test('directory scope retains selected local initiation without hiding unapplied home cuts', async (t) => {
  for (const mode of ['create', 'stock join']) {
    await t.step(mode, async () => {
      const f = await fixture();
      try {
        setConfigForTests({ facade: { phase: 'f2' } });
        const server = await f.edge.server();
        const owner = new DirectoryReplicas(server, f.fp, 'logical.test');
        const inventory = await exportDirectoryReplica(
          f.home,
          f.ht,
          f.node.node,
          f.bundle.id,
        );
        if (!inventory) throw new Error('missing initial directory');
        await f.ej.receive('home', [inventory]);
        await owner.apply(f.ej, inventory);
        // F1 inventories cannot prove an F2 membership scope complete. Preserve
        // that refusal, then install the real explicit empty bootstraps before
        // exercising local room initiation under an F2 inventory.
        await assertRejects(
          () => owner.scopeState('rooms'),
          MatrixError,
          'replica unavailable',
        );
        const memberships = new MembershipOperations(f.home, f.ht, f.hp);
        for (const localpart of ['alice', 'bob']) {
          // Alice's selected auth head is already delivered by fixture(). Do
          // not append and skip a new head before its later suffix-hole probe.
          if (localpart === 'bob') {
            await exportAccountAuth(
              f.home,
              f.ht,
              f.hp,
              f.bundle.id,
              localpart,
              false,
            );
          }
          await memberships.bootstrap(localpart, f.bundle.id);
        }
        const complete = await exportDirectoryReplica(
          f.home,
          f.ht,
          f.node.node,
          f.bundle.id,
          2,
        );
        if (!complete) throw new Error('missing F2 directory');
        await f.ej.receive('home', [complete]);
        await owner.apply(f.ej, complete);
        const signer = await testSigner('logical.test');
        let roomId: string;
        if (mode === 'create') {
          roomId = (await createRoom(f.edge, {
            creator: '@alice:logical.test',
            preset: 'public_chat',
          }, signer)).roomId;
        } else {
          const source = await makeFakeRoom({ roomId: '!stock:remote.test' });
          const { fetcher } = fakeFetcher({
            makeJoin: (user) => source.makeJoinAnswer(user),
            sendJoin: (event) => source.acceptSendJoin(event),
          });
          roomId = (await joinRemote(f.edge, {
            roomId: source.roomId,
            user: '@alice:logical.test',
            via: [source.server.name],
            signer,
            deps: {
              self: 'logical.test',
              keys: fakeKeyResolver(
                source.server,
                await testRemoteServer('logical.test'),
              ),
              fetcher,
            },
          })).roomId;
        }
        await recoverServer(f.edge);
        assertEquals(await owner.scopeState('room:' + roomId), 'ready');
        const admission = await owner.prepareRoomScope(roomId);
        await server.tx(admission.check);
        assertEquals(await owner.scopeState('rooms'), 'ready');
        assertEquals((await owner.snapshot())?.rooms, []);
        setConfigForTests({ facade: { phase: 'f1' } });
        assertEquals(await owner.scopeState('room:' + roomId), 'absent');
        setConfigForTests({ facade: { phase: 'f2' } });
        const refreshedAuth = await exportAccountAuth(
          f.home,
          f.ht,
          f.hp,
          f.bundle.id,
          'alice',
          false,
        );
        await f.ej.receive('home', [refreshedAuth]);
        assertThrows(
          admission.checkCurrent,
          MatrixError,
          'replica unavailable',
        );
        await assertRejects(
          () => owner.scopeState('room:' + roomId),
          MatrixError,
          'replica unavailable',
        );
        await assertRejects(
          () => owner.scopeState('rooms'),
          MatrixError,
          'replica unavailable',
        );
        await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(
          f.ej,
          refreshedAuth,
        );
        assertEquals(await owner.scopeState('room:' + roomId), 'ready');
        const control = await exportOwnerControl(
          f.home,
          f.ht,
          f.hp,
          f.bundle.id,
        );
        const repeatedControl = await (await f.home.server()).tx((conn) =>
          appendRecord(conn, f.node.node, {
            source: control.source,
            incarnation: control.incarnation,
            stream: control.stream,
            type: control.type,
            version: control.version,
            operationId: 'scope-control-replay',
            payload: control.payload,
          })
        );
        const beforeControl = await owner.prepareRoomScope(roomId);
        await f.ej.receive('home', [repeatedControl]);
        assertThrows(
          beforeControl.checkCurrent,
          MatrixError,
          'replica unavailable',
        );
        await assertRejects(
          () => owner.scopeState('room:' + roomId),
          MatrixError,
          'replica unavailable',
        );
        await f.owners.apply(f.ej, repeatedControl);
        assertEquals(await owner.scopeState('room:' + roomId), 'ready');
        const currentAdmission = await owner.prepareRoomScope(roomId);
        const unselected = await createRoom(f.edge, {
          creator: '@bob:logical.test',
          preset: 'public_chat',
        }, signer);
        const received = await makeFakeRoom({
          roomId: '!received:logical.test',
          creator: '@alice:logical.test',
          server: await makeRemoteServer('logical.test'),
        });
        const events = [...received.events.values()];
        await importReplicaGenesis(f.edge, {
          roomId: received.roomId,
          roomVersion: received.version,
          self: 'logical.test',
          keys: fakeKeyResolver(received.server),
          create: events[0],
          join: events[1],
        });
        await recoverServer(f.edge);
        for (
          const id of [
            unselected.roomId,
            received.roomId,
            '!arbitrary:logical.test',
          ]
        ) {
          assertEquals(await owner.scopeState('room:' + id), 'absent');
        }
        // The same old home inventory still cannot erase the authorized local fact.
        await f.ej.receive('home', [inventory]);
        assertEquals(await owner.scopeState('room:' + roomId), 'ready');
        const room = await openRoom(f.edge, roomId);
        const reverse = await exportRoomReplica(
          f.edge,
          room,
          'logical.test',
          'home',
          f.bundle.id,
        );
        if (!reverse) throw new Error('missing reverse bootstrap');
        const pending = await (await f.home.server()).tx((conn) =>
          appendRecord(conn, f.node.node, {
            source: 'home',
            incarnation: f.bundle.id,
            stream: reverse.stream,
            type: reverse.type,
            version: reverse.version,
            operationId: 'home-cut',
            payload: reverse.payload,
          })
        );
        await f.ej.receive('home', [pending]);
        await assertRejects(
          () => owner.scopeState('room:' + roomId),
          MatrixError,
          'replica unavailable',
        );
        await assertRejects(
          () => owner.scopeState('rooms'),
          MatrixError,
          'replica unavailable',
        );
        assertThrows(
          currentAdmission.checkCurrent,
          MatrixError,
          'replica unavailable',
        );
        const independent = await createRoom(f.edge, {
          creator: '@alice:logical.test',
          preset: 'public_chat',
        }, signer);
        await recoverServer(f.edge);
        assertEquals(
          await owner.scopeState('room:' + independent.roomId),
          'ready',
        );
        await f.edge.close();
        const reopened = await f.open('edge');
        try {
          const pairings = new Pairings(
            await reopened.server(),
            f.node.signer(),
            f.node.publicKey,
            'b'.repeat(64),
            f.node,
          );
          const cold = new DirectoryReplicas(
            await reopened.server(),
            pairings,
            'logical.test',
          );
          await assertRejects(
            () => cold.scopeState('room:' + roomId),
            MatrixError,
            'replica unavailable',
          );
          // A different selected local room stays ready across the same reopen;
          // the pending home stream fences only its own room.
          await recoverServer(reopened);
          assertEquals(
            await cold.scopeState('room:' + independent.roomId),
            'ready',
          );
        } finally {
          await reopened.close();
        }
      } finally {
        await f.close();
        setConfigForTests({});
      }
    });
  }
});

Deno.test('domain filters: signed bootstrap and suffix preserve immutable objects in both directions', async () => {
  const f = await fixture();
  try {
    await f.ht.tx((tx) =>
      tx.filters.insert('alice', '7', '{"room":{"timeline":{"limit":7}}}')
    );
    const id = await storeFilter(f.ht, 'alice', {
      room: { timeline: { limit: 1 } },
    });
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(records);
    assertEquals(await loadFilter(f.et, 'alice', '7'), {
      room: { timeline: { limit: 7 } },
    });
    assertEquals(await loadFilter(f.et, 'alice', id), {
      room: { timeline: { limit: 1 } },
    });
    const edgeId = await storeFilter(f.et, 'alice', {
      room: { timeline: { limit: 2 } },
    });
    for (const record of await f.es.export('alice')) {
      await f.hj.receive(f.node.node, [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    assertEquals(await loadFilter(f.ht, 'alice', edgeId), {
      room: { timeline: { limit: 2 } },
    });
    const before = await f.et.tx((tx) => tx.streams.heads());
    const homeCut = Math.max(...records.map((record) => record.sequence));
    const suffixId = await storeFilter(f.ht, 'alice', {
      account_data: { types: ['m.direct'] },
    });
    const suffix = (await f.hs.export('alice', f.bundle.id)).filter((record) =>
      record.sequence > homeCut
    );
    await f.toEdge(suffix);
    await f.toEdge(suffix);
    assertEquals(await loadFilter(f.et, 'alice', suffixId), {
      account_data: { types: ['m.direct'] },
    });
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), before);
    await f.edge.close();
    const reopened = await f.open('edge');
    try {
      const server = await reopened.server();
      const node = await loadNode(server, 'logical.test', 'edge_a');
      const pairings = new Pairings(
        server,
        node.signer(),
        node.publicKey,
        'b'.repeat(64),
        node,
      );
      const tenant = await enrolledTenant(
        reopened,
        pairings,
        'logical.test',
        'edge_a',
      );
      assertEquals(await loadFilter(tenant, 'alice', suffixId), {
        account_data: { types: ['m.direct'] },
      });
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain filters: old signed domain bootstrap cannot prove the new filter scope complete', async () => {
  const f = await fixture();
  try {
    const records = structuredClone(await f.hs.bootstrap('alice', f.bundle.id));
    const last = records.at(-1)!;
    const payload = last.payload as {
      body: DomainBootstrap & { filters?: unknown };
      signature: string;
    };
    delete payload.body.filters;
    payload.signature = await f.ht.signer().sign(canonicalJson(payload.body));
    last.operationId = 'domain-bootstrap:' +
      createHash('sha256').update(canonicalJson(payload.body)).digest('hex');
    last.hash = recordHash({
      source: last.source,
      incarnation: last.incarnation,
      stream: last.stream,
      sequence: last.sequence,
      type: last.type,
      version: last.version,
      operationId: last.operationId,
      previous: last.previous,
      payload: last.payload,
    });
    await f.toEdge(records);
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      new FacadeAuth(
        await f.edge.server(),
        f.fp,
        f.node,
        new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
        {
          replicatecredentials: false,
          allowstaleauth: false,
          authmaxstalehours: 1,
        },
      ),
    );
    assertEquals(await getAccountData(tenant, 'alice', '', 'm.direct'), null);
    await assertRejects(
      () => loadFilter(tenant, 'alice', '7'),
      MatrixError,
      'domain snapshot unavailable',
    );
  } finally {
    await f.close();
  }
});

async function completeOpenIdInventory(f: Awaited<ReturnType<typeof fixture>>) {
  const auth = await exportAccountAuth(
    f.home,
    f.ht,
    f.hp,
    f.bundle.id,
    'bob',
    false,
  );
  await f.ej.receive('home', [auth]);
  await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(f.ej, auth);
  await f.toEdge(await f.hs.bootstrap('bob', f.bundle.id));
  const directory = await exportDirectoryReplica(
    f.home,
    f.ht,
    f.node.node,
    f.bundle.id,
  );
  if (!directory) throw new Error('missing initial directory');
  await f.ej.receive('home', [directory]);
  await new DirectoryReplicas(await f.edge.server(), f.fp, 'logical.test')
    .apply(f.ej, directory);
}

Deno.test('domain OpenID: signed bootstrap captures legacy digests and suffix imports keep the original issuer', async () => {
  const f = await fixture();
  try {
    const now = Date.now(), legacy = '7'.repeat(64);
    const legacyHash = await hashToken(legacy);
    await f.ht.tx((tx) => tx.openid.insert(legacyHash, 'alice', now + 3600000));
    const issued = await issueOpenIdToken(f.ht, 'alice', now);
    const baseline = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(baseline);
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      new FacadeAuth(
        await f.edge.server(),
        f.fp,
        f.node,
        new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
        {
          replicatecredentials: false,
          allowstaleauth: false,
          authmaxstalehours: 1,
        },
      ),
    );
    for (const token of [legacy, issued.access_token]) {
      assertEquals(await openIdUserInfo(tenant, token, now), {
        sub: '@alice:logical.test',
      });
      assertEquals(await lookupToken(f.et, token), null);
    }
    const edgeToken = await issueOpenIdToken(tenant, 'alice', now);
    const before = await f.et.tx((tx) => tx.streams.heads());
    for (const record of await f.es.export('alice')) {
      await f.hj.receive(f.node.node, [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    assertEquals(await openIdUserInfo(f.ht, edgeToken.access_token, now), {
      sub: '@alice:logical.test',
    });
    const homeCut = Math.max(...baseline.map((record) => record.sequence));
    const suffix = await issueOpenIdToken(f.ht, 'alice', now);
    const records = (await f.hs.export('alice', f.bundle.id)).filter((record) =>
      record.sequence > homeCut
    );
    await f.toEdge(records);
    await f.toEdge(records);
    assertEquals(await openIdUserInfo(tenant, suffix.access_token, now), {
      sub: '@alice:logical.test',
    });
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), before);
    await completeOpenIdInventory(f);
    const unknown = await assertRejects(
      () => openIdUserInfo(tenant, 'not-a-token'),
      MatrixError,
    );
    assertEquals(unknown.errcode, 'M_UNKNOWN_TOKEN');
    const exported = await f.hs.export('alice', f.bundle.id);
    assertEquals(
      exported.some((record) => {
        const body = (record.payload as { body: DomainOperation }).body;
        return body.kind === 'domain-operation' &&
          body.operation.source === f.node.node;
      }),
      false,
    );
    await f.edge.close();
    const reopened = await f.open('edge');
    try {
      const coldNode = await loadNode(
        await reopened.server(),
        'logical.test',
        'edge_a',
      );
      const pairings = new Pairings(
        await reopened.server(),
        coldNode.signer(),
        coldNode.publicKey,
        'b'.repeat(64),
        coldNode,
      );
      const cold = await enrolledTenant(
        reopened,
        pairings,
        'logical.test',
        'edge_a',
      );
      for (
        const token of [
          legacy,
          issued.access_token,
          edgeToken.access_token,
          suffix.access_token,
        ]
      ) {
        assertEquals(await openIdUserInfo(cold, token, now), {
          sub: '@alice:logical.test',
        });
      }
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain OpenID: older bootstrap does not prove missing legacy credentials absent or enable issuance', async () => {
  const f = await fixture();
  try {
    await completeOpenIdInventory(f);
    const records = structuredClone(await f.hs.bootstrap('alice', f.bundle.id));
    const last = records.at(-1)!;
    const payload = last.payload as {
      body: DomainBootstrap;
      signature: string;
    };
    delete payload.body.openid;
    payload.signature = await f.ht.signer().sign(canonicalJson(payload.body));
    last.operationId = 'domain-bootstrap:' +
      createHash('sha256').update(canonicalJson(payload.body)).digest('hex');
    last.hash = recordHash({
      source: last.source,
      incarnation: last.incarnation,
      stream: last.stream,
      sequence: last.sequence,
      type: last.type,
      version: last.version,
      operationId: last.operationId,
      previous: last.previous,
      payload: last.payload,
    });
    await f.toEdge(records);
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      new FacadeAuth(
        await f.edge.server(),
        f.fp,
        f.node,
        new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
        {
          replicatecredentials: false,
          allowstaleauth: false,
          authmaxstalehours: 1,
        },
      ),
    );
    for (
      const operation of [
        () => openIdUserInfo(tenant, '7'.repeat(64)),
        () => issueOpenIdToken(tenant, 'alice'),
      ]
    ) {
      const error = await assertRejects(operation, MatrixError);
      assertEquals(error.status, 503);
      assertEquals(error.errcode, 'M_UNAVAILABLE');
    }
    assertEquals(await f.et.tx((tx) => tx.openid.operations('alice')), []);
  } finally {
    await f.close();
  }
});

Deno.test('domain OpenID: unseen selected account and later inventory receipt cannot prove bearer absence', async () => {
  const f = await fixture();
  try {
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    const directory = await exportDirectoryReplica(
      f.home,
      f.ht,
      f.node.node,
      f.bundle.id,
    );
    if (!directory) throw new Error('missing initial directory');
    await f.ej.receive('home', [directory]);
    await new DirectoryReplicas(await f.edge.server(), f.fp, 'logical.test')
      .apply(f.ej, directory);
    const authority = new FacadeAuth(
      await f.edge.server(),
      f.fp,
      f.node,
      new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
      {
        replicatecredentials: false,
        allowstaleauth: false,
        authmaxstalehours: 1,
      },
    );
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      authority,
    );
    const legacy = '6'.repeat(64),
      hash = await hashToken(legacy),
      now = Date.now();
    await f.ht.tx((tx) => tx.openid.insert(hash, 'bob', now + 3600000));
    const pending = await assertRejects(
      () => openIdUserInfo(tenant, legacy, now),
      MatrixError,
    );
    assertEquals(
      pending.status,
      503,
      'selected Bob has not supplied his private inventory',
    );
    const auth = await exportAccountAuth(
      f.home,
      f.ht,
      f.hp,
      f.bundle.id,
      'bob',
      false,
    );
    await f.ej.receive('home', [auth]);
    await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(f.ej, auth);
    await f.toEdge(await f.hs.bootstrap('bob', f.bundle.id));
    assertEquals(await openIdUserInfo(tenant, legacy, now), {
      sub: '@bob:logical.test',
    });
    const unknown = await assertRejects(
      () => openIdUserInfo(tenant, 'not-a-token'),
      MatrixError,
    );
    assertEquals(unknown.errcode, 'M_UNKNOWN_TOKEN');
    const prepared = await authority.prepare();
    const received = await (await f.home.server()).tx((conn) =>
      appendRecord(conn, f.node.node, {
        source: directory.source,
        incarnation: directory.incarnation,
        stream: directory.stream,
        type: directory.type,
        version: directory.version,
        operationId: 'openid-inventory-receive',
        payload: directory.payload,
      })
    );
    await f.ej.receive('home', [received]);
    const invalidated = await assertRejects(
      () =>
        (f.edge.tenant('logical.test')).then((db) =>
          db.tx((conn) =>
            prepared.check(conn, { kind: 'openid', hash: '0'.repeat(64) })
          )
        ),
      MatrixError,
    );
    assertEquals(
      invalidated.status,
      503,
      'a newly received directory invalidates prepared absence',
    );
  } finally {
    await f.close();
  }
});

Deno.test('retained backup cuts wait for predecessor projection', async function retainedBackupCutsWait() {
  const f = await fixture(true, () => 3);
  const room = '!retained:logical.test';
  const data = {
    first_message_index: 0,
    forwarded_count: 0,
    is_verified: true,
    session_data: { ciphertext: 'retained' },
  };
  try {
    await f.ht.tx((tx) =>
      tx.keyBackup.version('alice', 'post', undefined, {
        algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
        auth_data: { public_key: 'test' },
      })
    );
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await f.et.tx(async (tx) => {
      await tx.keyBackup.keys('alice', 'put', '1', room, 'first', data);
      await tx.keyBackup.keys('alice', 'put', '1', room, 'second', data);
    });
    const held = (await f.et.tx((tx) => tx.keyBackup.deltaPage('alice', 0)))
      .map(({ operation }) => operation)
      .filter(({ source }) => source === f.node.node);
    assertEquals(held.length, 4);
    const [firstSession, firstCut, secondSession, secondCut] = held;
    const accountKey = JSON.stringify([
      'account-data',
      'alice',
      '',
      'unrelated',
    ]);
    await putAccountData(f.et, 'alice', '', 'unrelated', { visible: true });
    const [unrelated] = await (await f.edge.tenant('logical.test')).tx(
      (conn) => readRegister(conn, accountKey).then(({ winner }) => [winner!]),
    );
    held.push(unrelated);
    const stream = {
      source: f.node.node,
      incarnation: f.node.incarnation,
      stream: domainStream('alice', 'logical.test'),
    };
    const claim = {
      archive: 'a'.repeat(64),
      retired: f.bundle.id,
      oldBinding: 'b'.repeat(64),
    };
    const readers = [...LINK_SUPPORTED, RETAINED_DOMAIN_CAPABILITY];
    const edge = await f.edge.server();
    const outgoing = new Journal(edge, readers);
    const incoming = new Journal(await f.home.server(), readers);
    await edge.tx((conn) =>
      writeArchivePrefix(
        conn,
        {
          id: 'retained-backup-test',
          archiveDigest: claim.archive,
          oldBinding: claim.oldBinding,
        },
        held.map(function archiveBackupFact(operation) {
          return archiveInput(claim.archive, 'store/tenant', {
            id: operation.operationId,
            family: 'domain',
            resource: operation.stream,
            key: ['domain-operation', operation.operationId],
            bytes: canonicalJson(operation),
          });
        }),
      )
    );
    const applyArchivedBackupFact = async function applyArchivedBackupFact(
      operation: RegisterOperation,
    ) {
      const record = await outgoing.append('home', {
        ...stream,
        ...RETAINED_DOMAIN_CAPABILITY,
        operationId: RESTORE_OPERATION_PREFIX + operation.operationId,
        payload: {
          kind: 'retained-domain',
          restore: {
            id: operation.operationId,
            digest: createHash('sha256').update(canonicalJson(operation))
              .digest('hex'),
          },
          claim,
          operation,
        },
      });
      await incoming.receive(f.node.node, [record]);
      assert(
        await f.hs.apply(
          incoming,
          stream,
          f.bundle.id,
          function readArchivedBackupFact(_claim, { operationId }) {
            return Promise.resolve(
              held.find((fact) => fact.operationId === operationId) ?? null,
            );
          },
        ),
      );
      return await incoming.result(f.node.node, 'in', stream, record);
    };
    await applyArchivedBackupFact(secondSession);
    const waiting = await applyArchivedBackupFact(secondCut);
    assertEquals(waiting?.result, {
      disposition: 'waiting',
      receipt: {
        operationId: secondCut.operationId,
        payloadHash: secondCut.payloadHash,
      },
    });
    assertEquals((await applyArchivedBackupFact(unrelated))?.result, {
      disposition: 'applied',
      receipt: {
        operationId: unrelated.operationId,
        payloadHash: unrelated.payloadHash,
      },
    });
    assertEquals(await getAccountData(f.ht, 'alice', '', 'unrelated'), {
      visible: true,
    });
    assertEquals((await applyArchivedBackupFact(firstCut))?.result, {
      disposition: 'waiting',
      receipt: {
        operationId: firstCut.operationId,
        payloadHash: firstCut.payloadHash,
      },
    });
    const limits = { maxItems: 10, maxBytes: 100_000 };
    const cutResults = async function cutResults() {
      const entries = await restoredReplayEntries(edge);
      return [firstCut, secondCut].map(({ operationId }) =>
        entries.find(({ id }) => id === operationId)?.result?.disposition
      );
    };
    const waitingAck = await incoming.acknowledgement(f.node.node, stream, {
      sequence: 0,
      hash: '',
    }, limits);
    await outgoing.ack(
      'home',
      stream,
      waitingAck.received,
      waitingAck.applied,
      waitingAck.results,
      true,
      recordRestoreAck,
    );
    assertEquals(await cutResults(), ['waiting', 'waiting']);
    assertEquals(
      await f.ht.tx((tx) => tx.keyBackup.keys('alice', 'get', '1', room)),
      { sessions: {} },
    );
    await applyArchivedBackupFact(firstSession);
    assertEquals(
      await f.ht.tx((tx) => tx.keyBackup.keys('alice', 'get', '1', room)),
      { sessions: { first: data, second: data } },
    );
    const unexpected = new Error('lost deferred ACK response');
    const finals: { sequence: number; hash: string; result: unknown }[][] = [];
    const finalized: string[] = [];
    await f.home.close();
    const cold = await f.open('home');
    try {
      const journal = new Journal(await cold.server(), readers);
      const failures: unknown[] = [];
      const reconciler = new JournalReconciler({
        journal,
        tenantDeferredResults: await cold.tenant('logical.test'),
        limits,
        apply: () => Promise.resolve(false),
        failed: (error) => failures.push(error),
        client: {
          peer: {
            server: 'logical.test',
            node: f.node.node,
            incarnation: f.node.incarnation,
            pairing: f.bundle.id,
            revision: 1,
          },
          async hello() {
            return {
              revision: 1,
              scopes: [],
              incoming: await outgoing.streams('home', 'in'),
              outgoing: await outgoing.streams('home', 'out'),
              exportAcks: [{
                ...stream,
                ...await outgoing.acknowledged('home', stream),
              }],
              retainedReplay: true,
            };
          },
          async ack(scope, ack) {
            const result = await outgoing.ack(
              'home',
              scope,
              ack.received,
              ack.applied,
              ack.results,
              true,
              async function saveRestoreResult(conn, record, result) {
                await recordRestoreAck(conn, record, result);
                if (
                  record.operationId ===
                    RESTORE_OPERATION_PREFIX + firstCut.operationId ||
                  record.operationId ===
                    RESTORE_OPERATION_PREFIX + secondCut.operationId
                ) {
                  finalized.push(record.operationId);
                }
              },
            );
            if (
              ack.results.length &&
              ack.results.every(({ sequence }) =>
                sequence < waitingAck.applied.sequence + 1
              )
            ) {
              finals.push([...ack.results]);
              if (finals.length === 1) throw unexpected;
            }
            return result;
          },
          pull() {
            throw new Error('all incoming facts already retained');
          },
          async push(scope, records, after) {
            await outgoing.receive('home', records);
            return await outgoing.acknowledgement('home', scope, after, limits);
          },
          notices() {
            throw new Error('no notices in manual reconciliation');
          },
        },
      });
      await reconciler.reconcile();
      await reconciler.drain();
      assertEquals(failures, [unexpected]);
      assertEquals(await cutResults(), ['applied', 'applied']);
      await reconciler.reconcile();
      await reconciler.drain();
      await reconciler.reconcile();
      await reconciler.drain();
      assertEquals(failures, [unexpected]);
      assertEquals(finals.length, 2);
      assertEquals(finals[0], finals[1]);
      assertEquals(
        finals[0].map(({ result }) => result),
        [firstCut, secondCut].map(
          function backupReceipt({ operationId, payloadHash }) {
            return {
              disposition: 'applied',
              receipt: { operationId, payloadHash },
            };
          },
        ),
      );
      assertEquals(
        finalized,
        [firstCut, secondCut].map(({ operationId }) =>
          RESTORE_OPERATION_PREFIX + operationId
        ),
      );
    } finally {
      await cold.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain backup: signed home revisions retain ciphertext, exact etags, deletes and consumer availability', async () => {
  const f = await fixture();
  const metadata = {
    algorithm: 'opaque',
    auth_data: { key: 'public', extension: 0.5 },
  };
  const data = {
    first_message_index: 2,
    forwarded_count: 0,
    is_verified: false,
    session_data: { ciphertext: 'private-ciphertext' },
  };
  try {
    await f.ht.tx((tx) =>
      tx.keyBackup.version('alice', 'post', undefined, metadata)
    );
    await f.ht.tx((tx) =>
      tx.keyBackup.keys('alice', 'put', '1', '!backup:logical.test', 's', data)
    );
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      new FacadeAuth(
        await f.edge.server(),
        f.fp,
        f.node,
        new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
        {
          replicatecredentials: false,
          allowstaleauth: false,
          authmaxstalehours: 1,
        },
      ),
    );
    assertEquals(
      await tenant.tx((tx) => tx.keyBackup.version('alice', 'get')),
      { ...metadata, version: '1', count: 1, etag: '1' },
    );
    assertEquals(
      await tenant.tx((tx) =>
        tx.keyBackup.keys('alice', 'get', '1', '!backup:logical.test', 's')
      ),
      data,
    );
    const absent = await assertRejects(
      () => tenant.tx((tx) => tx.keyBackup.version('alice', 'get', '999')),
      MatrixError,
    );
    assertEquals(absent.status, 404);
    const before = await tenant.tx((tx) => tx.streams.heads());
    const previous = Math.max(
      ...(await f.hs.export('alice', f.bundle.id)).map((record) =>
        record.sequence
      ),
    );
    await f.ht.tx((tx) =>
      tx.keyBackup.keys('alice', 'delete', '1', '!backup:logical.test', 's')
    );
    const suffix = (await f.hs.export('alice', f.bundle.id)).filter((record) =>
      record.sequence > previous
    );
    await f.ej.receive('home', suffix);
    // Pure reads retain the complete applied backup while the newer deletion
    // is received but unapplied; receiving alone grants no mutation authority.
    assertEquals(
      await tenant.tx((tx) => tx.keyBackup.version('alice', 'get')),
      { ...metadata, version: '1', count: 1, etag: '1' },
    );
    assertEquals(
      await tenant.tx((tx) =>
        tx.keyBackup.keys('alice', 'get', '1', '!backup:logical.test', 's')
      ),
      data,
    );
    const pending = await assertRejects(
      () =>
        tenant.tx((tx) =>
          tx.keyBackup.version('alice', 'post', undefined, metadata)
        ),
      MatrixError,
    );
    assertEquals(pending.status, 503);
    assertEquals(await tenant.tx((tx) => tx.streams.heads()), before);
    for (const record of suffix) await f.es.apply(f.ej, record);
    assertEquals(
      await tenant.tx((tx) => tx.keyBackup.version('alice', 'get')),
      { ...metadata, version: '1', count: 0, etag: '2' },
    );
    assertEquals(
      await tenant.tx((tx) => tx.keyBackup.keys('alice', 'get', '1')),
      { rooms: {} },
    );
    await f.toEdge(suffix);
    assertEquals(await tenant.tx((tx) => tx.streams.heads()), before);
    // Original home dots are retained, never echoed as facade authorship.
    assertEquals(
      (await f.es.export('alice')).filter((record) =>
        (record.payload as { body: DomainOperation }).body.operation.kind ===
          'backup'
      ),
      [],
    );
    await f.edge.close();
    const reopened = await f.open('edge');
    try {
      const node = await loadNode(
        await reopened.server(),
        'logical.test',
        'edge_a',
      );
      const pairing = new Pairings(
        await reopened.server(),
        node.signer(),
        node.publicKey,
        'b'.repeat(64),
        node,
      );
      const reopenedTenant = await enrolledTenant(
        reopened,
        pairing,
        'logical.test',
        'edge_a',
      );
      assertEquals(
        await reopenedTenant.tx((tx) => tx.keyBackup.version('alice', 'get')),
        { ...metadata, version: '1', count: 0, etag: '2' },
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain backup: legacy home versions are captured but older signed manifests cannot prove inventory', async () => {
  const f = await fixture();
  try {
    await (await f.home.tenant('logical.test')).tx((conn) =>
      conn.execute(
        'INSERT INTO backup_versions(localpart,version_no,algorithm,auth_data,etag,deleted) VALUES(?,?,?,?,?,0)',
        ['alice', 7, 'legacy', '{"key":"legacy-public"}', 4],
      )
    );
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(records);
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      new FacadeAuth(
        await f.edge.server(),
        f.fp,
        f.node,
        new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
        {
          replicatecredentials: false,
          allowstaleauth: false,
          authmaxstalehours: 1,
        },
      ),
    );
    assertEquals(
      await tenant.tx((tx) => tx.keyBackup.version('alice', 'get')),
      {
        version: '7',
        algorithm: 'legacy',
        auth_data: { key: 'legacy-public' },
        etag: '4',
        count: 0,
      },
    );
    const original = records.at(-1)!;
    const payload = structuredClone(original.payload) as {
      body: DomainBootstrap;
      signature: string;
    };
    delete payload.body.backups;
    payload.signature = await f.ht.signer().sign(canonicalJson(payload.body));
    const legacy = await appendRecordForBackup(f, payload);
    await f.toEdge([legacy]);
    const unavailable = await assertRejects(
      () => tenant.tx((tx) => tx.keyBackup.version('alice', 'get')),
      MatrixError,
    );
    assertEquals(unavailable.status, 503);
    assertEquals(await getAccountData(tenant, 'alice', '', 'm.direct'), null);
  } finally {
    await f.close();
  }
});

async function appendRecordForBackup(
  f: Awaited<ReturnType<typeof fixture>>,
  payload: { body: DomainBootstrap; signature: string },
) {
  return await (await f.home.server()).tx((conn) =>
    appendRecord(conn, f.node.node, {
      source: 'home',
      incarnation: f.bundle.id,
      stream: 'domain:@alice:logical.test',
      type: 'domain-operation',
      version: payload.body.presenceStatus === undefined ? 1 : 2,
      operationId: 'domain-bootstrap:' +
        createHash('sha256').update(canonicalJson(payload.body)).digest('hex'),
      payload,
    })
  );
}

Deno.test('domain link: semantic operations have an explicitly negotiated reader', () => {
  assertEquals(
    LINK_SUPPORTED.some((item) =>
      item.type === 'domain-operation' && item.version === 1
    ),
    true,
  );
});

Deno.test('domain link: user-facing register owners require complete domain bootstrap, independently of password availability', async () => {
  const f = await fixture();
  try {
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      new FacadeAuth(
        await f.edge.server(),
        f.fp,
        f.node,
        new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
        {
          replicatecredentials: false,
          allowstaleauth: false,
          authmaxstalehours: 1,
        },
      ),
    );
    const intents = [
      () => getAccountData(tenant, 'alice', '', 'm.direct'),
      () => getPublicProfile(tenant, 'alice'),
      () => rulesetFor(tenant, 'alice'),
      () =>
        putAccountData(tenant, 'alice', '', 'm.direct', { protected: true }),
      () => updateRoomTag(tenant, 'alice', '!r:logical.test', 'work', {}),
      () => setProfileField(tenant, 'alice', 'org.example.field', 'value'),
      () => setDisplayName(tenant, 'alice', 'guarded legacy name'),
      () => setAvatarUrl(tenant, 'alice', 'mxc://logical.test/guarded'),
      () => setRuleEnabled(tenant, 'alice', 'override', '.m.rule.master', true),
    ];
    const before = await f.et.tx((tx) => tx.streams.heads());
    for (const intent of intents) {
      await assertRejects(intent, MatrixError, 'domain snapshot unavailable');
    }
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), before);
    assertEquals(await f.et.tx((tx) => tx.accountData.operations('alice')), []);
    assertEquals(await f.et.tx((tx) => tx.profiles.operations('alice')), []);
    assertEquals(await f.et.tx((tx) => tx.pushRules.operations('alice')), []);

    const bootstrap = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(bootstrap);
    assertEquals(await getAccountData(tenant, 'alice', '', 'm.direct'), null);
    assertEquals(
      (await getPublicProfile(tenant, 'alice'))?.displayname,
      'Alice',
    );
    assertEquals(
      await rulesetFor(tenant, 'alice'),
      await rulesetFor(f.ht, 'alice'),
    );
    await putAccountData(tenant, 'alice', '', 'm.direct', {
      after: 'complete',
    });
    assertEquals(await getAccountData(tenant, 'alice', '', 'm.direct'), {
      after: 'complete',
    });
    await updateRoomTag(tenant, 'alice', '!r:logical.test', 'work', {
      order: 0.5,
    });
    assertEquals(
      await getAccountData(tenant, 'alice', '!r:logical.test', 'm.tag'),
      { tags: { work: { order: 0.5 } } },
    );
    await setProfileField(tenant, 'alice', 'org.example.field', 'value');
    assertEquals(
      (await getPublicProfile(tenant, 'alice'))?.['org.example.field'],
      'value',
    );
    await setRuleEnabled(tenant, 'alice', 'override', '.m.rule.master', true);
    assertEquals((await rulesetFor(tenant, 'alice')).override[0].enabled, true);

    await putAccountData(f.ht, 'alice', '', 'm.direct', { suffix: true });
    const cut = Math.max(...bootstrap.map((record) => record.sequence));
    const suffix = (await f.hs.export('alice', f.bundle.id)).filter((record) =>
      record.sequence > cut
    );
    await f.ej.receive('home', suffix);
    assertEquals(await getAccountData(tenant, 'alice', '', 'm.direct'), {
      after: 'complete',
    });
    for (const record of suffix) await f.es.apply(f.ej, record);
    assertEquals(await getAccountData(tenant, 'alice', '', 'm.direct'), {
      suffix: true,
    });
    const profile = await getPublicProfile(tenant, 'alice');
    const rules = await rulesetFor(tenant, 'alice');
    await f.edge.close();
    const reopened = await f.open('edge');
    try {
      const pairings = new Pairings(
        await reopened.server(),
        f.node.signer(),
        f.node.publicKey,
        'b'.repeat(64),
        f.node,
      );
      const restored = await enrolledTenant(
        reopened,
        pairings,
        'logical.test',
        'edge_a',
        new FacadeAuth(
          await reopened.server(),
          pairings,
          f.node,
          new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
          {
            replicatecredentials: false,
            allowstaleauth: false,
            authmaxstalehours: 1,
          },
        ),
      );
      assertEquals(await getAccountData(restored, 'alice', '', 'm.direct'), {
        suffix: true,
      });
      assertEquals(await getPublicProfile(restored, 'alice'), profile);
      assertEquals(await rulesetFor(restored, 'alice'), rules);
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain admission: retained reads survive a newer suffix while mutations still refuse', async () => {
  const f = await fixture();
  try {
    const bootstrap = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(bootstrap);
    const authority = new FacadeAuth(
      await f.edge.server(),
      f.fp,
      f.node,
      new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
      {
        replicatecredentials: false,
        allowstaleauth: false,
        authmaxstalehours: 1,
      },
    );
    const prepared = await authority.prepare();
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      prepared,
    );
    assertEquals(await getAccountData(tenant, 'alice', '', 'm.direct'), null);
    await putAccountData(f.ht, 'alice', '', 'm.direct', { pending: true });
    const cut = Math.max(...bootstrap.map((record) => record.sequence));
    const suffix = (await f.hs.export('alice', f.bundle.id)).filter((record) =>
      record.sequence > cut
    );
    assertEquals(suffix.length > 0, true);
    await f.ej.receive('home', suffix);
    const intents = [
      () => putAccountData(tenant, 'alice', '', 'm.direct', { stale: true }),
      () => updateRoomTag(tenant, 'alice', '!r:logical.test', 'work', {}),
      () => setProfileField(tenant, 'alice', 'org.example.field', 'stale'),
      () => setDisplayName(tenant, 'alice', 'stale name'),
      () => setAvatarUrl(tenant, 'alice', 'mxc://logical.test/stale'),
      () => setRuleEnabled(tenant, 'alice', 'override', '.m.rule.master', true),
    ];
    const before = await f.et.tx((tx) => tx.streams.heads());
    assertEquals(await getAccountData(tenant, 'alice', '', 'm.direct'), null);
    assertEquals(
      (await getPublicProfile(tenant, 'alice'))?.displayname,
      'Alice',
    );
    assertEquals(
      await rulesetFor(tenant, 'alice'),
      await rulesetFor(f.ht, 'alice'),
    );
    for (const intent of intents) {
      await assertRejects(intent, MatrixError, 'domain snapshot unavailable');
    }
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), before);
    for (const record of suffix) await f.es.apply(f.ej, record);
    // Application restores fresh admission, never the earlier mutation permit.
    await assertRejects(intents[0], MatrixError, 'domain snapshot unavailable');
    assertEquals(await getAccountData(tenant, 'alice', '', 'm.direct'), {
      pending: true,
    });
    const current = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      authority,
    );
    assertEquals(await getAccountData(current, 'alice', '', 'm.direct'), {
      pending: true,
    });
  } finally {
    await f.close();
  }
});

Deno.test('domain applied reads: every register owner serves HTTP during suffix application without admitting writes or ACKs', async (t) => {
  for (const owner of ['account-data', 'profile', 'push-rules']) {
    await t.step(owner, async () => {
      const token = 'applied-read-token';
      const f = await fixture(token);
      let http: Deno.HttpServer<Deno.NetAddr> | undefined;
      let application: Promise<boolean> | undefined;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      try {
        await putAccountData(f.ht, 'alice', '', 'm.direct', { applied: true });
        await putAccountData(f.ht, 'alice', '', 'm.ignored_user_list', {
          ignored_users: { '@ignored:logical.test': {} },
        });
        await putAccountData(f.ht, 'alice', '!r:logical.test', 'm.tag', {
          tags: { applied: {} },
        });
        const bootstrap = await f.hs.bootstrap('alice', f.bundle.id);
        await f.toEdge(bootstrap);
        const authority = new FacadeAuth(
          await f.edge.server(),
          f.fp,
          f.node,
          new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
          {
            replicatecredentials: false,
            allowstaleauth: true,
            authmaxstalehours: 1,
          },
        );
        const tenant = await enrolledTenant(
          f.edge,
          f.fp,
          'logical.test',
          'edge_a',
          authority,
        );
        setConfigForTests({ server: { name: 'logical.test', role: 'facade' } });
        const unused = () =>
          Promise.reject(new Error('unused replica service'));
        await openReplicaApp(f.edge, tenant, {
          requireReadScope: unused,
          prepareReadRoomScope: unused,
          requireScope: unused,
          prepareRoomScope: unused,
          keyDocument: unused,
          publicRooms: unused,
          keys: keyStore(await f.edge.server(), { signer: f.node.signer() }),
          signer: f.node.signer(),
        });
        http = Deno.serve({
          hostname: '127.0.0.1',
          port: 0,
          onListen: () => {},
        }, await pathfinder({ roots: ['api/endpoints/matrix/'] }));
        const request = async (path: string, body?: unknown) => {
          const response = await fetch(
            `http://127.0.0.1:${http!.addr.port}/_matrix/client/v3/${path}`,
            {
              method: body === undefined ? 'GET' : 'PUT',
              headers: {
                authorization: 'Bearer ' + token,
                'content-type': 'application/json',
              },
              body: body === undefined ? undefined : JSON.stringify(body),
            },
          );
          return { status: response.status, body: await response.json() };
        };
        const paths = {
          'account-data': 'user/@alice:logical.test/account_data/m.direct',
          profile: 'profile/@alice:logical.test/displayname',
          'push-rules': 'pushrules/global/override/.m.rule.master/enabled',
        };
        const path = paths[owner as keyof typeof paths];
        const baseline = await request(path);
        assertEquals(baseline.status, 200, JSON.stringify(baseline));
        if (owner === 'account-data') {
          await putAccountData(f.ht, 'alice', '', 'm.direct', { newer: true });
        } else if (owner === 'profile') {
          await setProfileField(f.ht, 'alice', 'displayname', 'New Alice');
        } else {
          await setRuleEnabled(
            f.ht,
            'alice',
            'override',
            '.m.rule.master',
            true,
          );
        }
        // Freeze this owner's sender record before exporting the later tail.
        await f.hs.export('alice', f.bundle.id);
        // A second record remains unapplied after this owner's semantic commit.
        await putAccountData(f.ht, 'alice', '', 'm.tail', { pending: true });
        const suffix = (await f.hs.export('alice', f.bundle.id)).filter((
          record,
        ) => record.sequence > bootstrap.at(-1)!.sequence).sort((a, b) =>
          a.sequence - b.sequence
        );
        assertEquals(suffix.length >= 2, true);
        assertEquals(
          (suffix[0].payload as { body: DomainOperation }).body.operation.kind,
          owner,
        );
        await f.ej.receive('home', suffix);
        const before = await f.ej.heads('home', 'in', suffix[0]);
        const news = await f.et.tx((tx) => tx.streams.heads());
        assertEquals(await request(path), baseline);
        const refusedBody = owner === 'account-data'
          ? {}
          : owner === 'profile'
          ? { displayname: 'denied' }
          : { enabled: false };
        assertEquals(
          (await request(path, refusedBody)).status,
          503,
        );
        assertEquals(await f.et.tx((tx) => tx.streams.heads()), news);
        assertEquals(await f.ej.heads('home', 'in', suffix[0]), before);
        const complete = f.ej.complete.bind(f.ej);
        f.ej.complete = async (...args) => {
          entered.resolve();
          await release.promise;
          return await complete(...args);
        };
        application = f.es.apply(f.ej, suffix[0]);
        void application.then(
          () =>
            entered.reject(
              new Error('application completed before journal entry'),
            ),
          entered.reject,
        );
        await entered.promise;
        const applied = owner === 'account-data'
          ? { newer: true }
          : owner === 'profile'
          ? { displayname: 'New Alice' }
          : { enabled: true };
        const semanticNews = await f.et.tx((tx) => tx.streams.heads());
        assertEquals(await request(path), { status: 200, body: applied });
        assertEquals((await request(path, refusedBody)).status, 503);
        // Every ordinary accessor, including visibility's ignored-user policy,
        // shares this intent. None may stamp news or advance the held ACK.
        assertEquals(
          await listGlobalAccountData(tenant, 'alice'),
          await listGlobalAccountData(f.et, 'alice'),
        );
        assertEquals(
          await listGlobalAccountDataSince(tenant, 'alice', 0),
          await listGlobalAccountDataSince(f.et, 'alice', 0),
        );
        assertEquals(
          await listRoomAccountData(tenant, 'alice', '!r:logical.test'),
          await listRoomAccountData(f.et, 'alice', '!r:logical.test'),
        );
        assertEquals(
          await accountDataMax(tenant, 'alice'),
          await accountDataMax(f.et, 'alice'),
        );
        assertEquals(
          await pushStreamSeq(tenant, 'alice'),
          await pushStreamSeq(f.et, 'alice'),
        );
        assertEquals(
          await tenant.tx((tx) =>
            captureAccountData(tx, 'alice', 'logical.test', null)
          ),
          await f.et.tx((tx) =>
            captureAccountData(tx, 'alice', 'logical.test', null)
          ),
        );
        assertEquals([
          ...await ignoredSenders({
            tenant,
            userId: '@alice:logical.test',
            deviceId: null,
          }),
        ], ['@ignored:logical.test']);
        assertEquals(await f.et.tx((tx) => tx.streams.heads()), semanticNews);
        assertEquals(await f.ej.heads('home', 'in', suffix[0]), before);
        release.resolve();
        await application;
        f.ej.complete = complete;
        for (const record of suffix.slice(1)) await f.es.apply(f.ej, record);
        assertEquals(await request(path), { status: 200, body: applied });
      } finally {
        release.resolve();
        if (application) await Promise.allSettled([application]);
        await drainResources([
          () => http?.shutdown(),
          closeApp,
          () => f.close(),
          () => setConfigForTests({}),
        ]);
      }
    });
  }
});

Deno.test('domain feature reads: private consumers retain applied values without admitting newer-suffix mutations', async (t) => {
  const token = 'feature-applied-read-token';
  const f = await fixture(token);
  let http: Deno.HttpServer<Deno.NetAddr> | undefined;
  try {
    const filter = { room: { timeline: { limit: 3 } } };
    await (await f.home.server()).execute(
      'INSERT INTO forgotten(user,room) VALUES(?,?)',
      ['@alice:logical.test', '!feature:logical.test'],
    );
    await (await f.edge.server()).execute(
      "INSERT INTO memberships(user,room,membership,event,seq) VALUES(?,?,'leave',?,1)",
      ['@alice:logical.test', '!feature:logical.test', '$feature-leave'],
    );
    const filterId = await storeFilter(f.ht, 'alice', filter);
    await f.ht.tx((tx) =>
      tx.keyBackup.version('alice', 'post', undefined, {
        algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
        auth_data: { public_key: 'opaque' },
      })
    );
    await setPresence(
      await f.home.server(),
      '@alice:logical.test',
      'online',
      'before reconnect',
    );
    const bootstrap = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(bootstrap);
    const directory = await exportDirectoryReplica(
      f.home,
      f.ht,
      f.node.node,
      f.bundle.id,
    );
    assert(directory);
    const server = await f.edge.server();
    await f.ej.receive('home', [directory]);
    await new DirectoryReplicas(server, f.fp, 'logical.test')
      .apply(f.ej, directory);
    const { roomId } = await createRoom(f.edge, {
      creator: '@alice:logical.test',
    }, f.node.signer());
    await project(f.edge, roomId);
    let snapshots = 0;
    const authority = new FacadeAuth(
      {
        ...server,
        query(sql, values) {
          if (sql.startsWith('SELECT s.received,s.applied,v.ready,')) {
            snapshots++;
          }
          return server.query(sql, values);
        },
      },
      f.fp,
      f.node,
      new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
      {
        replicatecredentials: false,
        allowstaleauth: true,
        authmaxstalehours: 1,
      },
    );
    const tenant = await enrolledTenant(
      f.edge,
      f.fp,
      'logical.test',
      'edge_a',
      authority,
    );
    setConfigForTests({ server: { name: 'logical.test', role: 'facade' } });
    const unused = () => Promise.reject(new Error('unused replica service'));
    await openReplicaApp(f.edge, tenant, {
      requireReadScope: unused,
      prepareReadRoomScope: unused,
      requireScope: unused,
      prepareRoomScope: unused,
      keyDocument: unused,
      publicRooms: unused,
      keys: keyStore(await f.edge.server(), { signer: f.node.signer() }),
      signer: f.node.signer(),
    });
    http = Deno.serve(
      { hostname: '127.0.0.1', port: 0, onListen: () => {} },
      facadeAuthRequest(await pathfinder({ roots: ['api/endpoints/matrix/'] })),
    );
    const notifications = async () => {
      const response = await fetch(
        `http://127.0.0.1:${http!.addr.port}/_matrix/client/v3/notifications`,
        { headers: { authorization: 'Bearer ' + token } },
      );
      assertEquals(response.status, 200, await response.clone().text());
      return await response.json();
    };
    const reads = {
      filters: () => loadFilter(tenant, 'alice', filterId),
      pushers: () => listPushers(tenant, 'alice'),
      backups: () => tenant.tx((tx) => tx.keyBackup.version('alice', 'get')),
      schedules: () => tenant.tx((tx) => tx.delayedEvents.list('alice')),
      notifications,
      rooms: async () => roomsFor(await f.edge.server(), '@alice:logical.test'),
      sliding: async () =>
        slidingListSnapshot(await f.edge.server(), '@alice:logical.test'),
      membership: async () =>
        membershipOf(
          await f.edge.server(),
          '!feature:logical.test',
          '@alice:logical.test',
        ),
    };
    const sync = async function requestSync(since?: string) {
      const before = snapshots;
      const params = new URLSearchParams({ timeout: '0' });
      if (since) params.set('since', since);
      const response = await fetch(
        `http://127.0.0.1:${http!.addr.port}/_matrix/client/v3/sync?${params}`,
        { headers: { authorization: 'Bearer ' + token } },
      );
      const result = await response.json();
      assertEquals(response.status, 200, JSON.stringify(result));
      assertEquals(snapshots - before, 1, 'directory reads in one sync');
      return result;
    };
    const initial = await sync();
    assert(
      typeof initial.next_batch === 'string' && initial.next_batch.length > 0,
    );
    assertEquals(
      initial.presence.events[0]?.content.status_msg,
      'before reconnect',
    );
    const baseline = new Map<string, unknown>();
    for (const [name, read] of Object.entries(reads)) {
      baseline.set(name, await read());
    }
    assertEquals(baseline.get('filters'), filter);
    assertEquals(baseline.get('membership'), {
      roomId: '!feature:logical.test',
      membership: 'leave',
      eventId: '$feature-leave',
      seq: 1,
      forgotten: true,
    });
    await putAccountData(f.ht, 'alice', '', 'm.pending-feature-tail', {
      pending: true,
    });
    await f.hs.export('alice', f.bundle.id);
    await setPresence(
      await f.home.server(),
      '@alice:logical.test',
      'online',
      'after reconnect',
    );
    const suffix = (await f.hs.export('alice', f.bundle.id)).filter((record) =>
      record.sequence > bootstrap.at(-1)!.sequence
    );
    assert(suffix.length > 0);
    await f.ej.receive('home', suffix);
    const before = await f.ej.heads('home', 'in', suffix[0]);
    const news = await f.et.tx((tx) => tx.streams.heads());
    for (const [name, read] of Object.entries(reads)) {
      await t.step(
        name,
        async () => assertEquals(await read(), baseline.get(name)),
      );
    }
    await assertRejects(
      () => storeFilter(tenant, 'alice', {}),
      MatrixError,
      'domain snapshot unavailable',
    );
    await assertRejects(
      () => issueOpenIdToken(tenant, 'alice'),
      MatrixError,
      'domain snapshot unavailable',
    );
    await assertRejects(
      async () =>
        prepareRejoin(
          await f.edge.server(),
          '!feature:logical.test',
          '@alice:logical.test',
        ),
      MatrixError,
      'forget snapshot unavailable',
    );
    await assertRejects(
      async () =>
        roomsFor(await f.edge.server(), '@alice:logical.test', 'admission'),
      MatrixError,
      'forget snapshot unavailable',
    );
    await assertRejects(
      async () =>
        membershipOf(
          await f.edge.server(),
          '!feature:logical.test',
          '@alice:logical.test',
          'admission',
        ),
      MatrixError,
      'forget snapshot unavailable',
    );
    assertEquals(await f.ej.heads('home', 'in', suffix[0]), before);
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), news);
    const { eventId } = await sendLocal(await openRoom(f.edge, roomId), {
      type: 'm.room.message',
      sender: '@alice:logical.test',
      content: { msgtype: 'm.text', body: 'held while home catches up' },
    }, f.node.signer());
    await project(f.edge, roomId);
    const during = await sync(initial.next_batch);
    assert(typeof during.next_batch === 'string');
    assert(during.rooms.join[roomId].timeline.events.some(
      (event: { event_id: string }) => event.event_id === eventId,
    ));
    assert(!JSON.stringify(during.presence).includes('after reconnect'));
    assertEquals(
      during.presence.events.map((
        event: { sender: string; content: { status_msg?: string } },
      ) => [event.sender, event.content.status_msg]),
      [['@alice:logical.test', undefined]],
    );
    assertEquals(await f.ej.heads('home', 'in', suffix[0]), before);
    await f.toEdge(suffix);
    const after = await sync(during.next_batch);
    assertEquals(
      after.presence.events[0]?.content.status_msg,
      'after reconnect',
    );
  } finally {
    await drainResources([
      () => http?.shutdown(),
      closeApp,
      () => f.close(),
      () => setConfigForTests({}),
    ]);
  }
});

Deno.test('domain applied reads: account and control bindings remain mandatory', async (t) => {
  for (const column of ['pairing', 'grant_revision', 'owner_revision']) {
    await t.step(column, async () => {
      const f = await fixture();
      try {
        await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
        const authority = new FacadeAuth(
          await f.edge.server(),
          f.fp,
          f.node,
          new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
          {
            replicatecredentials: false,
            allowstaleauth: false,
            authmaxstalehours: 1,
          },
        );
        const tenant = await enrolledTenant(
          f.edge,
          f.fp,
          'logical.test',
          'edge_a',
          await authority.prepare(),
        );
        await (await f.edge.tenant('logical.test')).execute(
          `UPDATE account_auth_snapshots SET ${column}=? WHERE localpart='alice'`,
          [column === 'pairing' ? 'different-pairing' : 999],
        );
        for (
          const read of [
            () => getAccountData(tenant, 'alice', '', 'm.direct'),
            () => getPublicProfile(tenant, 'alice'),
            () => rulesetFor(tenant, 'alice'),
          ]
        ) await assertRejects(read, MatrixError, 'domain snapshot unavailable');
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('domain link: server presence effect and exact ACK roll back together', async function testServerDomainCompletion() {
  const f = await fixture();
  let stopObserving = () => {};
  try {
    const user = '@alice:logical.test';
    const edge = await f.edge.server();
    await setPresence(await f.home.server(), user, 'online', 'baseline');
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await setPresence(await f.home.server(), user, 'online', 'atomic status');
    const records = await f.hs.export('alice', f.bundle.id);
    const index = records.findLastIndex((item) =>
      (item.payload as { body: { operation: { kind: string } } }).body
        .operation.kind === 'presence-status'
    );
    assert(index >= 0);
    const record = records[index];
    await f.toEdge(records.slice(0, index));
    assertEquals((await getPresence(edge, user)).statusMsg, 'baseline');
    const readEffect = function readPresenceEffect() {
      return edge.query('SELECT status_msg,seq FROM presence WHERE user_id=?', [
        user,
      ]);
    };
    const before = await readEffect();
    await f.ej.receive('home', [record]);
    const ready = await f.ej.heads('home', 'in', record);
    assertEquals(ready.received.hash, record.hash);
    assertEquals(ready.applied.sequence + 1, record.sequence);
    const statuses: (string | null)[] = [];
    stopObserving = onEphemeral(function collectImportedStatus(db, change) {
      if (
        db.path === edge.path && change.kind === 'presence' &&
        change.userId === user
      ) {
        statuses.push(change.row.statusMsg);
      }
    });
    await edge.exec(
      "CREATE TRIGGER fail_domain_ack BEFORE UPDATE OF result_json ON facade_record_payloads BEGIN SELECT RAISE(ABORT,'domain ACK rollback'); END",
    );
    await assertRejects(
      () => f.es.apply(f.ej, record),
      Error,
      'domain ACK rollback',
    );
    const held = await f.ej.heads('home', 'in', record);
    assertEquals(held.received.hash, record.hash);
    assertEquals(held.applied, ready.applied);
    assertEquals(
      await readEffect(),
      before,
      'presence must roll back with its ACK',
    );
    assertEquals(statuses, []);
    await edge.exec('DROP TRIGGER fail_domain_ack');
    assertEquals(await f.es.apply(f.ej, record), true);
    assertEquals(
      (await f.ej.heads('home', 'in', record)).applied.hash,
      record.hash,
    );
    const committed = await getPresence(edge, user);
    assertEquals(committed.statusMsg, 'atomic status');
    assertEquals(await f.es.apply(f.ej, record), false);
    assertEquals(await getPresence(edge, user), committed);
    assertEquals(statuses, ['atomic status']);
  } finally {
    stopObserving();
    await f.close();
  }
});

async function closeDomainReceiptFixture(
  f: Pick<Awaited<ReturnType<typeof fixture>>, 'close'>,
  cold?: Pick<Store, 'close'>,
) {
  try {
    await cold?.close();
  } finally {
    await f.close();
  }
}

Deno.test('domain receipt fixture reports a reopened store close failure after fixture cleanup', async function testDomainReceiptCleanup() {
  const failure = new Error('reopened store close failed');
  let closed = false;
  const f = {
    async close() {
      await Promise.resolve();
      closed = true;
    },
  };
  const cold = {
    close() {
      return Promise.reject(failure);
    },
  };
  const reported = await assertRejects(
    () => closeDomainReceiptFixture(f, cold),
    Error,
    failure.message,
  );
  assert(reported === failure);
  assert(
    closed,
    'fixture cleanup must finish before reporting the close failure',
  );
});

Deno.test('domain link: exact tenant domain effect finishes after signed retirement', async function testTenantDomainReceipt() {
  const f = await fixture();
  let cold: Store | undefined;
  try {
    const value = { ciphertext: 'exact committed value' };
    await putAccountData(f.ht, 'alice', '', 'm.secret_storage.key', value);
    await f.capture();
    const [record] = await f.hs.export('alice', f.bundle.id);
    await f.ej.receive('home', [record]);
    const loseDomainAck = function loseDomainAck(): Promise<never> {
      return Promise.reject(new Error('lost domain ACK after tenant commit'));
    };
    f.ej.apply = loseDomainAck;
    f.ej.complete = loseDomainAck;
    await assertRejects(
      () => f.es.apply(f.ej, record),
      Error,
      'lost domain ACK after tenant commit',
    );
    assertEquals(
      await getAccountData(f.et, 'alice', '', 'm.secret_storage.key'),
      value,
    );
    const news = await f.et.tx((tx) => tx.streams.heads());
    assertEquals((await f.ej.heads('home', 'in', record)).applied.sequence, 0);
    await f.fp.retire(await f.hp.revoke(f.bundle.id), 'a'.repeat(64));
    await f.edge.close();
    cold = await f.open('edge');
    const db = await cold.server(),
      tenant = await openTenant(cold, 'logical.test');
    const journal = new Journal(db, LINK_SUPPORTED);
    const pairings = new Pairings(
      db,
      f.node.signer(),
      f.node.publicKey,
      'b'.repeat(64),
      f.node,
    );
    const receiver = new DomainOperations(cold, tenant, pairings, f.node);
    try {
      assertEquals(await receiver.apply(journal, record), true);
    } catch (cause) {
      throw new Error('the exact tenant domain receipt must finish', { cause });
    }
    assertEquals(
      (await journal.heads('home', 'in', record)).applied.hash,
      record.hash,
    );
    assertEquals(await tenant.tx((tx) => tx.streams.heads()), news);
    assertEquals(
      await getAccountData(tenant, 'alice', '', 'm.secret_storage.key'),
      value,
    );
  } finally {
    await closeDomainReceiptFixture(f, cold);
  }
});

Deno.test('domain link: signed owner operations reconcile both directions without export echoes or duplicate news', async () => {
  const f = await fixture();
  try {
    await putAccountData(f.ht, 'alice', '', 'm.secret_storage.key', {
      ciphertext: 'protected',
      fraction: 0.25,
    });
    await putAccountData(f.ht, 'alice', '!r:logical.test', 'm.tag', {
      tags: { work: { order: 0.5 } },
    });
    await setProfileField(f.ht, 'alice', 'displayname', 'Home Alice');
    await f.capture();
    const sent = await f.hs.export('alice', f.bundle.id);
    assertEquals(
      [
        ...new Set(
          sent.map((record) =>
            (record.payload as { body: { operation: { kind: string } } }).body
              .operation.kind
          ),
        ),
      ].sort(),
      ['account-data', 'profile', 'push-rules', 'tags'],
    );
    await f.toEdge(sent);
    assertEquals(
      await getAccountData(f.et, 'alice', '', 'm.secret_storage.key'),
      { ciphertext: 'protected', fraction: 0.25 },
    );
    assertEquals(
      await f.et.tx((tx) => tx.profiles.get('alice')).then((p) =>
        p?.displayname
      ),
      'Home Alice',
    );
    assertEquals(await f.es.export('alice'), []);
    assertEquals(await f.hs.export('alice', f.bundle.id), sent);
    const news = await f.et.tx((tx) => tx.streams.heads());
    // Simulate the crash window AFTER the semantic owner committed but BEFORE
    // the server journal's applied receipt. Replay must not stamp new news.
    await (await f.edge.server()).execute(
      "UPDATE facade_streams SET applied=0,applied_hash='' WHERE direction='in' AND stream=?",
      [sent[0].stream],
    );
    await (await f.edge.server()).tx(async (conn) => {
      await conn.execute(
        "UPDATE facade_record_payloads SET result_json=NULL WHERE id IN (SELECT id FROM facade_records WHERE direction='in' AND stream=?)",
        [sent[0].stream],
      );
      await conn.execute(
        "UPDATE facade_records SET result_bytes=NULL WHERE direction='in' AND stream=?",
        [sent[0].stream],
      );
    });
    for (const record of sent) {
      assertEquals(await f.es.apply(f.ej, record), true);
    }
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), news);
    await putAccountData(f.et, 'alice', '', 'm.secret_storage.key', {
      ciphertext: 'edge-winner',
    });
    await setProfileField(f.et, 'alice', 'displayname', 'Edge Alice');
    const reverse = await f.es.export('alice');
    assertEquals(reverse.length, 2);
    for (const record of reverse) {
      await f.hj.receive('edge_a', [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    assertEquals(
      await getAccountData(f.ht, 'alice', '', 'm.secret_storage.key'),
      { ciphertext: 'edge-winner' },
    );
    assertEquals(
      await f.ht.tx((tx) => tx.profiles.get('alice')).then((p) =>
        p?.displayname
      ),
      'Edge Alice',
    );
    assertEquals(await f.hs.export('alice', f.bundle.id), sent);
    const old = new Journal(await f.edge.server(), LINK_CAPABILITIES);
    await assertRejects(
      () => old.receive('home', [sent[0]]),
      LinkError,
      'unsupported record type',
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain link: source admission is durable even before receiver receipt evidence arrives', async () => {
  const f = await fixture();
  try {
    await (await f.home.server()).tx((conn) =>
      recordReceiptOperation(conn, {
        roomId: '!r:logical.test',
        userId: '@alice:logical.test',
        receiptType: 'm.read.private',
        threadId: null,
        eventIds: ['$target'],
        ts: 1,
        admission: { membershipEvent: '$original-join' },
      })
    );
    const sent = await f.hs.export('alice', f.bundle.id);
    assertEquals(sent.length, 1);
    await f.toEdge(sent);
    const rows = await (await f.edge.server()).tx((conn) =>
      receiptOperations(conn, '@alice:logical.test')
    );
    assertEquals(rows.length, 1);
    assertEquals(rows[0].kind, 'receipt');
    assertEquals(
      await (await f.edge.server()).query(
        "SELECT applied FROM domain_operations WHERE kind='receipt'",
      ),
      [{ applied: 0 }],
    );
    assertEquals((await f.ej.heads('home', 'in', sent[0])).applied.sequence, 1);
    assertEquals(await f.es.export('alice'), []);
    await f.edge.close();
    const reopened = await f.open('edge');
    try {
      assertEquals(
        await (await reopened.server()).tx((conn) =>
          receiptOperations(conn, '@alice:logical.test')
        ),
        rows,
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('domain link: rejects forged signatures, source, grant, account and future control before ACK', async (t) => {
  for (
    const fault of [
      'signature',
      'source',
      'grant',
      'account',
      'future-control',
      'revoked',
    ]
  ) {
    await t.step(fault, async () => {
      const f = await fixture();
      try {
        await putAccountData(f.ht, 'alice', '', 'm.secret_storage.key', {
          ciphertext: 'protected',
        });
        const [original] = await f.hs.export('alice', f.bundle.id);
        const record = structuredClone(original);
        const payload = record.payload as {
          body: Record<string, unknown> & {
            operation: { operationId: string; source: string };
          };
          signature: string;
        };
        if (fault === 'source') {
          payload.body.source = payload.body.operation.source = 'edge_a';
        }
        if (fault === 'grant') payload.body.grantRevision = 99;
        if (fault === 'account') payload.body.localpart = 'bob';
        if (fault === 'future-control') payload.body.ownerRevision = 99;
        if (fault !== 'signature') {
          payload.signature = await f.ht.signer().sign(
            canonicalJson(payload.body),
          );
        } else payload.signature = 'A'.repeat(86);
        record.operationId = 'domain:' +
          createHash('sha256').update(
            canonicalJson([
              payload.body.pairing,
              payload.body.grantRevision,
              payload.body.ownerRevision,
              payload.body.operation.operationId,
            ]),
          ).digest('hex');
        record.hash = recordHash({
          source: record.source,
          incarnation: record.incarnation,
          stream: record.stream,
          sequence: record.sequence,
          type: record.type,
          version: record.version,
          operationId: record.operationId,
          previous: record.previous,
          payload: record.payload,
        });
        await f.ej.receive('home', [record]);
        if (fault === 'revoked') {
          await (await f.edge.server()).execute(
            "UPDATE facade_pairings SET state='revoked'",
          );
        }
        await assertRejects(() => f.es.apply(f.ej, record), LinkError);
        assertEquals(
          (await f.ej.heads('home', 'in', record)).applied.sequence,
          0,
        );
        assertEquals(
          await getAccountData(f.et, 'alice', '', 'm.secret_storage.key'),
          null,
        );
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('domain link: selected account scope is required for export and reverse application', async () => {
  const f = await fixture();
  try {
    await putAccountData(f.ht, 'bob', '', 'm.secret_storage.key', {
      ciphertext: 'bob-only',
    });
    await assertRejects(
      () => f.hs.export('bob', f.bundle.id),
      LinkError,
      'not selected',
    );
    await f.toEdge(await f.hs.export('alice', f.bundle.id));
    await putAccountData(f.et, 'alice', '', 'm.secret_storage.key', {
      ciphertext: 'edge-only',
    });
    const [record] = await f.es.export('alice');
    await f.hj.receive('edge_a', [record]);
    await (await f.home.server()).execute(
      'DELETE FROM facade_exports WHERE scope=?',
      ['auth:@alice:logical.test'],
    );
    await assertRejects(
      () => f.hs.apply(f.hj, record, f.bundle.id),
      LinkError,
      'not selected',
    );
    assertEquals(
      (await f.hj.heads('edge_a', 'in', record)).applied.sequence,
      0,
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain bootstrap: explicit complete owner cut enables scope only after all signed operations apply', async () => {
  const f = await fixture();
  try {
    await putAccountData(f.ht, 'alice', '', 'm.secret_storage.key', {
      ciphertext: 'complete-bootstrap',
    });
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    const marker = records.at(-1)!;
    const view = (marker.payload as { body: DomainBootstrap }).body;
    assertEquals(view.kind, 'domain-bootstrap');
    assertEquals(view.tenant.length >= 3, true);
    assertEquals(view.receipts, []);
    await f.toEdge(records.slice(0, -1));
    assertEquals(
      await (await f.edge.server()).query(
        'SELECT ready FROM facade_scopes WHERE scope=?',
        [marker.stream],
      ),
      [],
    );
    await f.toEdge([marker]);
    assertEquals(
      await (await f.edge.server()).query(
        'SELECT ready,source_cut FROM facade_scopes WHERE scope=?',
        [marker.stream],
      ),
      [{ ready: 1, source_cut: marker.sequence }],
    );
    assertEquals(
      await getAccountData(f.et, 'alice', '', 'm.secret_storage.key'),
      { ciphertext: 'complete-bootstrap' },
    );
    assertEquals(await f.hs.bootstrap('alice', f.bundle.id), records);
    assertEquals(await f.es.export('alice'), []);
    await assertRejects(
      () => f.es.bootstrap('alice', f.bundle.id),
      LinkError,
      'only home',
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain bootstrap: missing owner facts prevent readiness and ACK until authentic replay restores them', async () => {
  const f = await fixture();
  try {
    await putAccountData(f.ht, 'alice', '', 'm.secret_storage.key', {
      ciphertext: 'retained-fact',
    });
    const records = await f.hs.bootstrap('alice', f.bundle.id),
      marker = records.at(-1)!;
    await f.toEdge(records.slice(0, -1));
    const operation = (records.find((record) =>
      (record.payload as { body: DomainOperation }).body.operation?.kind ===
        'account-data'
    )!.payload as { body: DomainOperation }).body.operation;
    const db = await f.edge.tenant('logical.test');
    await db.execute('DELETE FROM domain_operations WHERE operation_id=?', [
      operation.operationId,
    ]);
    await f.ej.receive('home', [marker]);
    await assertRejects(
      () =>
        f.es.apply(f.ej, marker),
      LinkError,
      'awaits retained facts',
    );
    assertEquals(
      (await f.ej.heads('home', 'in', marker)).applied.sequence,
      marker.sequence - 1,
    );
    assertEquals(
      await (await f.edge.server()).query(
        'SELECT ready FROM facade_scopes WHERE scope=?',
        [marker.stream],
      ),
      [],
    );
    const before = await f.et.tx((tx) => tx.streams.heads());
    await f.et.tx((tx) => tx.accountData.import(operation));
    assertEquals(await f.es.apply(f.ej, marker), true);
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), before);
    assertEquals(
      await (await f.edge.server()).query(
        'SELECT ready FROM facade_scopes WHERE scope=?',
        [marker.stream],
      ),
      [{ ready: 1 }],
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain bootstrap review: home restores an authenticated facade-origin fact before declaring completeness', async () => {
  const f = await fixture();
  try {
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await putAccountData(f.et, 'alice', '', 'm.secret_storage.key', {
      ciphertext: 'facade-retained-by-home',
    });
    const reverse = await f.es.export('alice');
    for (const record of reverse) {
      await f.hj.receive(f.node.node, [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    assertEquals(
      await getAccountData(f.ht, 'alice', '', 'm.secret_storage.key'),
      { ciphertext: 'facade-retained-by-home' },
    );
    const operation = (reverse.find((record) =>
      (record.payload as { body: DomainOperation }).body.operation.kind ===
        'account-data'
    )!.payload as { body: DomainOperation }).body.operation;
    // Same missing-owner-fact boundary as the existing authentic-replay test,
    // but this fact was authored here and durably admitted at home.
    await (await f.edge.tenant('logical.test')).execute(
      'DELETE FROM domain_operations WHERE operation_id=?',
      [operation.operationId],
    );
    const bootstrap = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(bootstrap);
    assertEquals(
      (await f.et.tx((tx) =>
        tx.accountData.operations('alice')
      )).some((held) => held.operationId === operation.operationId),
      true,
    );
    assertEquals(
      await f.hs.export('alice', f.bundle.id),
      bootstrap.filter((record) =>
        (record.payload as { body: { kind: string } }).body.kind ===
          'domain-operation'
      ),
    );
  } finally {
    await f.close();
  }
});

Deno.test('domain history: every owner restores original facts without new news or export echoes', async () => {
  const f = await fixture();
  try {
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    await putAccountData(f.et, 'alice', '', 'm.secret_storage.key', {
      ciphertext: 'retained',
    });
    await putAccountData(f.et, 'alice', '!r:logical.test', 'm.tag', {
      tags: { edge: { order: 0.25 } },
    });
    await setProfileField(f.et, 'alice', 'displayname', 'Retained edge');
    await putRule(f.et, 'alice', 'override', 'edge', {
      actions: ['dont_notify'],
      conditions: [],
    }, {});
    await (await f.edge.server()).tx((conn) =>
      recordReceiptOperation(conn, {
        roomId: '!r:logical.test',
        userId: '@alice:logical.test',
        receiptType: 'm.read.private',
        threadId: null,
        eventIds: ['$pending-target'],
        ts: 1,
        admission: { membershipEvent: '$original-join' },
      })
    );
    const reverse = await f.es.export('alice');
    for (const record of reverse) {
      await f.hj.receive(f.node.node, [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    const operations = reverse.map((record) =>
      (record.payload as { body: DomainOperation }).body.operation
    );
    assertEquals([...new Set(operations.map((op) => op.kind))].sort(), [
      'account-data',
      'profile',
      'push-rules',
      'receipt',
      'tags',
    ]);
    const before = await f.et.tx((tx) => tx.streams.heads());
    for (const operation of operations) {
      await (await (operation.kind === 'receipt'
        ? f.edge.server()
        : f.edge.tenant('logical.test'))).execute(
          'DELETE FROM domain_operations WHERE operation_id=?',
          [operation.operationId],
        );
    }
    const records = await f.hs.bootstrap('alice', f.bundle.id);
    await f.toEdge(records);
    const restored = [
      ...await f.et.tx(async (tx) => [
        ...await tx.accountData.operations('alice'),
        ...await tx.profiles.operations('alice'),
        ...await tx.pushRules.operations('alice'),
      ]),
      ...await (await f.edge.server()).tx((conn) =>
        receiptOperations(conn, '@alice:logical.test')
      ),
    ];
    for (const operation of operations) {
      assertEquals(
        restored.find((op) => op.operationId === operation.operationId),
        operation,
      );
    }
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), before);
    assertEquals(await f.es.export('alice'), reverse);
    assertEquals(
      await (await f.edge.server()).query(
        "SELECT applied FROM domain_operations WHERE kind='receipt'",
      ),
      [{ applied: 0 }],
    );
    await f.toEdge(records);
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), before);
  } finally {
    await f.close();
  }
});

Deno.test('domain history: retained prior-incarnation context permits current successors but not fresh historical authorship', async () => {
  const f = await fixture();
  try {
    // A home-retained owner fact from an earlier enrollment. No current source
    // can author it; bootstrap must preserve that original identity and closure.
    const conn = await f.home.tenant('logical.test');
    const { operation: prior } = await conn.tx((tx) =>
      writeRegister(
        tx,
        { source: 'edge_a', incarnation: 'prior-authenticated-incarnation' },
        JSON.stringify(['account-data', 'alice', '', 'm.secret_storage.key']),
        'account-data',
        JSON.stringify({ ciphertext: 'old-retained' }),
      )
    );
    await putAccountData(f.ht, 'alice', '', 'm.secret_storage.key', {
      ciphertext: 'home-successor',
    });
    // Ordinary export can precede the historical predecessor. Its signed
    // successor stays pending rather than blocking the journal before history.
    await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
    assertEquals(
      await getAccountData(f.et, 'alice', '', 'm.secret_storage.key'),
      { ciphertext: 'home-successor' },
    );
    await putAccountData(f.et, 'alice', '', 'm.secret_storage.key', {
      ciphertext: 'current-successor',
    });
    const reverse = await f.es.export('alice');
    for (const record of reverse) {
      await f.hj.receive(f.node.node, [record]);
      await f.hs.apply(f.hj, record, f.bundle.id);
    }
    assertEquals(
      await getAccountData(f.ht, 'alice', '', 'm.secret_storage.key'),
      { ciphertext: 'current-successor' },
    );
    const retained = (await f.et.tx((tx) => tx.accountData.operations('alice')))
      .find((op) => op.operationId === prior.operationId)!;
    await assertRejects(
      () => f.et.tx((tx) => tx.accountData.import(retained)),
      Error,
      'domain source unavailable',
    );
    // A structurally valid but unknown historical context is not authority.
    const { operation: forged } = await conn.tx((tx) =>
      writeRegister(
        tx,
        { source: 'edge_a', incarnation: 'never-admitted' },
        JSON.stringify(['account-data', 'alice', '', 'm.other']),
        'account-data',
        '{}',
      )
    );
    const { operation: next } = await conn.tx((tx) =>
      writeRegister(
        tx,
        { source: f.node.node, incarnation: f.node.incarnation },
        forged.semanticKey,
        'account-data',
        '{"next":true}',
      )
    );
    const before = await f.et.tx((tx) => tx.streams.heads());
    await f.et.tx((tx) => tx.accountData.import(next));
    assertEquals(await getAccountData(f.et, 'alice', '', 'm.other'), null);
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), before);
    // Persisting an unrelated stream's dot cannot authenticate this predecessor.
    await (await f.edge.tenant('logical.test')).tx((tx) =>
      importRegisterOperation(tx, {
        ...forged,
        semanticKey: JSON.stringify([
          'account-data',
          'alice',
          '',
          'm.unrelated',
        ]),
        stream: 'register:' +
          JSON.stringify(['account-data', 'alice', '', 'm.unrelated']),
        operationId: JSON.stringify([
          forged.source,
          forged.incarnation,
          'register:' +
          JSON.stringify(['account-data', 'alice', '', 'm.unrelated']),
          forged.sequence,
        ]),
      })
    );
    await f.et.tx((tx) => tx.accountData.import(next));
    assertEquals(await getAccountData(f.et, 'alice', '', 'm.other'), null);
    assertEquals(await f.et.tx((tx) => tx.streams.heads()), before);
  } finally {
    await f.close();
  }
});

Deno.test('domain history: authenticated current home, account and control bindings precede owner import and ACK', async (t) => {
  for (
    const fault of [
      'signature',
      'payload',
      'account',
      'grant',
      'future-control',
      'source',
      'ordinary-echo',
    ]
  ) {
    await t.step(fault, async () => {
      const f = await fixture();
      try {
        await f.toEdge(await f.hs.bootstrap('alice', f.bundle.id));
        await putAccountData(f.et, 'alice', '', 'm.secret_storage.key', {
          ciphertext: 'retained',
        });
        for (const record of await f.es.export('alice')) {
          await f.hj.receive(f.node.node, [record]);
          await f.hs.apply(f.hj, record, f.bundle.id);
        }
        const records = await f.hs.bootstrap('alice', f.bundle.id);
        const original = records.find((r) =>
          (r.payload as { body: { kind: string } }).body.kind ===
            'domain-history'
        )!;
        const record = structuredClone(original);
        const payload = record.payload as {
          body:
            | DomainOperation
            | import('#engine/facade/domain-control.ts').DomainHistory;
          signature: string;
        };
        if (fault === 'account') payload.body.localpart = 'bob';
        if (fault === 'grant') payload.body.grantRevision++;
        if (fault === 'future-control') payload.body.ownerRevision = 99;
        if (fault === 'source') payload.body.source = 'edge_a';
        if (fault === 'ordinary-echo') payload.body.kind = 'domain-operation';
        if (fault !== 'signature') {
          payload.signature = await f.ht.signer().sign(
            canonicalJson(payload.body),
          );
        } else payload.signature = 'A'.repeat(86);
        if (fault === 'payload') {
          payload.body.operation.payload = '{"ciphertext":"substituted"}';
        }
        record.operationId = (payload.body.kind === 'domain-history'
          ? 'domain-history:'
          : 'domain:') +
          createHash('sha256').update(
            canonicalJson([
              payload.body.pairing,
              payload.body.grantRevision,
              payload.body.ownerRevision,
              payload.body.operation.operationId,
            ]),
          ).digest('hex');
        record.hash = recordHash({
          source: record.source,
          incarnation: record.incarnation,
          stream: record.stream,
          sequence: record.sequence,
          type: record.type,
          version: record.version,
          operationId: record.operationId,
          previous: record.previous,
          payload: record.payload,
        });
        await f.ej.receive('home', [record]);
        const before = await f.ej.heads('home', 'in', record);
        await assertRejects(() =>
          f.es.apply(f.ej, record), LinkError);
        assertEquals(
          (await f.ej.heads('home', 'in', record)).applied,
          before.applied,
        );
        assertEquals(
          await getAccountData(f.et, 'alice', '', 'm.secret_storage.key'),
          { ciphertext: 'retained' },
        );
      } finally {
        await f.close();
      }
    });
  }
});
import { sanitizeRestoredTenant } from '#engine/tenant/restore.ts';
