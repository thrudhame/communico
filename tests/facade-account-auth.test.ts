import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { config } from '#engine/config.ts';
import { canonicalJson } from '#engine/canonical.ts';
import {
  AccountSnapshots,
  exportAccountAuth,
  exportSessionAuthority,
  startAccountExports,
} from '#engine/facade/accounts.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { DeviceOperations } from '#engine/facade/devices.ts';
import { notifyExportChange } from '#engine/facade/export-wakes.ts';
import { Journal } from '#engine/facade/journal.ts';
import {
  exportOwnerControl,
  OwnerControls,
  publicationIdentity,
} from '#engine/facade/ownership.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { JournalReconciler, startInboxWorker } from '#engine/facade/worker.ts';
import {
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  type Stream,
} from '#engine/facade/protocol.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { projectTenant } from '#engine/server/project-tenant.ts';
import { withProjectionLock } from '#engine/server/project.ts';
import { Capacity } from '#engine/store/capacity.ts';
import { openStore } from '#engine/store/index.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import {
  type AccountAuth,
  installAccountAuth,
  requireAccountAuth,
} from '#engine/tenant/account-auth.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { withAccountAuthClock } from '#engine/tenant/auth-clock.ts';
import {
  changePassword,
  deactivateUser,
  loginUser,
  registerUser,
  verifyUserPassword,
} from '#engine/tenant/users.ts';
import {
  hashToken,
  lookupToken,
  revokeAllTokens,
} from '#engine/tenant/auth.ts';
import {
  captureSessionAuthority,
  recordRefreshReplacement,
} from '#engine/tenant/session-authority.ts';
import { deleteDevices } from '#engine/tenant/devices.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { insertMessage } from '#engine/tenant/todevice.ts';
import { validateUpload } from '#engine/tenant/e2ee.ts';
import { bounded } from './helpers/server-process.ts';
import {
  AuthLinkHealth,
  FacadeAuth,
  facadeAuthRequest,
  pollDeliveryWindowMs,
} from '#engine/facade/auth.ts';
import { Conn } from '#engine/store/db.ts';
import { consumeRefreshToken } from '#engine/tenant/auth.ts';
import { PASSWORD_FLOWS, requireUia, uiaAction } from '#engine/tenant/uia.ts';
import { historicalTenantSchema } from './fixtures/tenant-schema-history.ts';
import { exportKeyRoster, FacadeKeys } from '#engine/facade/control.ts';
import { VerificationUnavailable } from '#engine/facade/signing-authority.ts';
import {
  applicationScope,
  facadeFailure,
  FacadeObservations,
  observeJournalApplication,
} from './helpers/facade-process.ts';
import {
  pendingTenantProjection,
  recordTenantProjection,
  setTenantProjector,
} from '#engine/tenant/hooks.ts';

Deno.test('auth import waits for mixed ownership activation and resumes on its applied cut', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const attempt = Promise.withResolvers<ReturnType<typeof facadeFailure>>();
  const observations = new FacadeObservations();
  const tenant = await f.edge.tenant('logical.test');
  // Store views are independent capabilities; hold the exact owner's view.
  const owners = new OwnerControls(await f.edge.server(), tenant, f.fp, f.node);
  const receiver = new AccountSnapshots(f.edge, f.et, f.fp, owners);
  const tx = tenant.tx;
  let worker: ReturnType<typeof startInboxWorker> | undefined;
  try {
    const control = await f.nextOwner(false);
    const account = await f.emit();
    await f.journal.receive('home', [account]);
    let held = false;
    tenant.tx = new Proxy(tx, {
      async apply(target, receiver, args) {
        if (!held) {
          held = true;
          entered.resolve();
          await release.promise; // Hold only the owner write, not readiness reads.
        }
        return await Reflect.apply(target, receiver, args);
      },
    });
    const report = (...args: Parameters<typeof facadeFailure>) => {
      const event = facadeFailure(...args);
      observations.accept(event);
      if (args[2]?.stream === account.stream) attempt.resolve(event);
    };
    f.journal.apply = observeJournalApplication(
      f.journal.apply,
      (peer, record) => observations.accept({ kind: 'applied', peer, record }),
      report,
    );
    let completed = false;
    const outcome = observations.fact(
      { peer: 'home', ...account },
      (record) => record.hash === account.hash,
    ).then((record) => {
      completed = true;
      return record;
    }, (error) => error);
    worker = startInboxWorker({
      journal: f.journal,
      peer: 'home',
      pollseconds: 60,
      changed: () => {},
      apply: async (stream) => {
        if (stream.stream === control.stream) {
          return await owners.apply(f.journal, stream);
        }
        await entered.promise;
        return await receiver.apply(f.journal, stream);
      },
      failed: (error, stream, after) =>
        report(
          'inbox',
          error,
          stream ? applicationScope('home', stream, after) : undefined,
        ),
    });
    const pending = await bounded(attempt.promise);
    assertEquals(pending.kind, 'blocked');
    assertEquals(completed, false);
    assertEquals(
      (await f.journal.heads('home', 'in', account)).applied.sequence,
      0,
    );
    release.resolve(); // Only owner application progress re-drives the auth stream.
    const result = await bounded(outcome);
    assertEquals(completed, true);
    assertEquals(result.hash, account.hash);
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), true);
    await worker.close();
    worker = undefined;
    tenant.tx = tx;
    // Corrupt, consistently stored control hashes are not pending activation.
    for (const db of [await f.edge.server(), tenant]) {
      await db.execute(
        'UPDATE facade_owner_activation SET body_hash=? WHERE pairing=?',
        ['0'.repeat(64), f.bundle.id],
      );
    }
    const corrupt = await assertRejects(() => owners.ready(), MatrixError);
    assertEquals(facadeFailure('ownership', corrupt).kind, 'failure');
  } finally {
    release.resolve();
    tenant.tx = tx;
    await worker?.close();
    await f.close();
  }
});

Deno.test('auth publication migration upgrades tenant27 without inventing a publication for older snapshots', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'auth-publication-upgrade-' });
  const config = (name: string) => ({
    dir: dir + '/' + name,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  });
  let old = await openStore(config('old'), {
    schemas: { tenant: historicalTenantSchema(27) },
  });
  const fresh = await openStore(config('fresh'), {
    schemas: { tenant: tenantSchema },
  });
  try {
    const tenant = await openTenant(old, 'logical.test', { create: true });
    await registerUser(tenant, {
      localpart: 'alice',
      password: 'pw',
      accessToken: null,
    });
    const publicKey = tenant.publicB64;
    const db = await old.tenant('logical.test');
    await db.execute(
      'INSERT INTO account_auth_snapshots(localpart,pairing,grant_revision,owner_revision,source_cut,revision,material_hash,captured_ms,checked_ms,credentials) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ['alice', 'pair', 1, 1, 7, 1, 'a'.repeat(64), 1, 1, 1],
    );
    const snapshots = await db.query('SELECT * FROM account_auth_snapshots');
    await old.close();
    old = await openStore(config('old'), { schemas: { tenant: tenantSchema } });
    await openTenant(fresh, 'logical.test', { create: true });
    const upgraded = await old.tenant('logical.test');
    const sql =
      "SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name";
    assertEquals(
      await upgraded.query(sql),
      await (await fresh.tenant('logical.test')).query(sql),
    );
    assertEquals(
      await upgraded.query('SELECT * FROM account_auth_snapshots'),
      snapshots,
    );
    assertEquals(
      await upgraded.query('SELECT * FROM account_auth_publications'),
      [],
    );
    const reopened = await openTenant(old, 'logical.test');
    assertEquals(reopened.publicB64, publicKey);
    assertEquals(await verifyUserPassword(reopened, 'alice', 'pw'), true);
  } finally {
    await old.close();
    await fresh.close();
    await Deno.remove(dir, { recursive: true });
  }
});

async function fixture(
  installOwner = true,
  controlledCapacity = false,
  checkpointlogbytes = 65536,
) {
  const dir = await Deno.makeTempDir({ prefix: 'facade-account-auth-' });
  const capacity = controlledCapacity
    ? new Capacity([`${dir}/edge`])
    : undefined;
  let refusal: Error | undefined;
  if (capacity) {
    const reserve = capacity.tryReserveNative.bind(capacity);
    capacity.tryReserveNative = function (path, creates, bytes) {
      return refusal ? Promise.reject(refusal) : reserve(path, creates, bytes);
    };
  }
  const open = (name: string) =>
    openStore({
      dir: dir + '/' + name,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes,
      maxopenfiles: 8,
      idleseconds: 300,
    }, {
      schemas: { server: serverSchema, tenant: tenantSchema },
      capacityOwner: name === 'edge' ? capacity : undefined,
    });
  const home = await open('home'), edge = await open('edge');
  const ht = await openTenant(home, 'logical.test', { create: true });
  await registerUser(ht, {
    localpart: 'alice',
    password: 'pw',
    accessToken: null,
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
  const journal = new Journal(await edge.server(), LINK_SUPPORTED);
  const owners = new OwnerControls(
    await edge.server(),
    await edge.tenant('logical.test'),
    fp,
    node,
  );
  const owner = await exportOwnerControl(home, ht, hp, bundle.id);
  await journal.receive('home', [owner]);
  if (installOwner) await owners.apply(journal, owner);
  const receiver = new AccountSnapshots(edge, et, fp, owners);
  const emit = (credentials = true) =>
    exportAccountAuth(home, ht, hp, bundle.id, 'alice', credentials);
  return {
    refuseWrites(error?: Error) {
      refusal = error;
    },
    open,
    home,
    edge,
    ht,
    et,
    hp,
    fp,
    node,
    owner,
    owners,
    bundle,
    journal,
    receiver,
    emit,
    async guarded(
      settings: {
        replicatecredentials: boolean;
        allowstaleauth: boolean;
        authmaxstalehours: number;
      },
      health = new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
    ) {
      const ingress = new FacadeAuth(
        await edge.server(),
        fp,
        node,
        health,
        settings,
      );
      return {
        ingress,
        health,
        tenant: await enrolledTenant(
          edge,
          fp,
          'logical.test',
          'edge_a',
          ingress,
        ),
      };
    },
    async nextOwner(install = true) {
      const body = { ...(await owners.ready()), revision: 2 };
      const signed = {
        body,
        signature: await ht.signer().sign(canonicalJson(body)),
      };
      const record = await new Journal(await home.server(), LINK_SUPPORTED)
        .append('edge_a', {
          source: 'home',
          incarnation: bundle.id,
          stream: 'owner-control',
          type: 'owner-control',
          version: 1,
          operationId: 'owner-control-revision-2',
          payload: signed,
        });
      // Simulate the home control owner's publication of its next revision.
      await (await home.server()).execute(
        'UPDATE facade_owner_activation SET revision=2 WHERE pairing=?',
        [bundle.id],
      );
      await journal.receive('home', [record]);
      if (install) await owners.apply(journal, record);
      return record;
    },
    async close() {
      await home.close();
      await edge.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

function runAuthRequest(run: () => Promise<void>) {
  return facadeAuthRequest<Deno.NetAddr>(async function runTestRequest() {
    await run();
    return new Response();
  })(new Request('http://logical.test/'), {
    remoteAddr: { transport: 'tcp', hostname: '127.0.0.1', port: 1 },
    completed: Promise.resolve(),
  });
}

Deno.test('scheduled account auth export publishes changes and renewals without idle writes', async function scheduledAuthExports() {
  const f = await fixture();
  try {
    const server = await f.home.server();
    const tenant = await f.home.tenant(f.ht.serverName);
    const now = Date.now();
    const refreshMs = 60_000;
    const emit = (time: number, localpart = 'alice') =>
      exportAccountAuth(
        f.home,
        f.ht,
        f.hp,
        f.bundle.id,
        localpart,
        true,
        time,
        refreshMs,
      );
    const observeAlice = async function observeAlice() {
      const [journal] = await server.query(
        "SELECT COUNT(*) AS records FROM facade_records WHERE direction='out' AND incarnation=? AND stream=?",
        [f.bundle.id, `auth:@alice:${f.ht.serverName}`],
      );
      const [counter] = await tenant.query(
        "SELECT value FROM counters WHERE name='account_auth_source'",
      );
      const [source] = await tenant.query(
        "SELECT * FROM account_auth_sources WHERE localpart='alice'",
      );
      return { records: journal.records, cut: counter.value, source };
    };

    assert(await emit(now));
    const initial = await observeAlice();
    const firstIdle = await emit(now + 1);
    const lastIdle = await emit(now + refreshMs - 1);
    assertEquals(await observeAlice(), initial, 'idle exports changed storage');
    assertEquals([firstIdle, lastIdle], [null, null]);

    assert(await emit(now + refreshMs), 'freshness renewal at the boundary');
    const renewed = await observeAlice();
    assertEquals(renewed.records, Number(initial.records) + 1);
    assertEquals(renewed.cut, Number(initial.cut) + 1);
    assertEquals(renewed.source.revision, initial.source.revision);
    assertEquals(renewed.source.captured_ms, now + refreshMs);

    await changePassword(f.ht, 'alice', 'new password', {
      logoutDevices: false,
    });
    assert(
      await emit(now + refreshMs + 1),
      'password change exports immediately',
    );
    await loginUser(f.ht, {
      localpart: 'alice',
      password: 'new password',
      deviceId: 'NEW',
      refresh: false,
    });
    assert(
      await emit(now + refreshMs + 2),
      'session change exports immediately',
    );
    await deactivateUser(f.ht, 'alice');
    assert(await emit(now + refreshMs + 3), 'deactivation exports immediately');
    const changed = await observeAlice();
    assertEquals(changed.records, Number(renewed.records) + 3);
    assertEquals(changed.cut, Number(renewed.cut) + 3);
    assertEquals(changed.source.revision, Number(renewed.source.revision) + 3);

    await registerUser(f.ht, {
      localpart: 'bob',
      password: 'pw',
      accessToken: null,
    });
    const first = await emit(now + refreshMs + 4, 'bob');
    assert(first, 'new account exports immediately');
    assertEquals(first.sequence, 1);
    assertEquals((await observeAlice()).cut, Number(changed.cut) + 1);
  } finally {
    await f.close();
  }
});

Deno.test('scheduled auth export retries a capture if journal append failed', async function retryUnpublishedAuth() {
  const f = await fixture();
  try {
    const db = await f.home.server();
    const now = Date.now();
    const emit = (time: number) =>
      exportAccountAuth(
        f.home,
        f.ht,
        f.hp,
        f.bundle.id,
        'alice',
        true,
        time,
        Number.POSITIVE_INFINITY,
      );
    assert(await emit(now));
    await changePassword(f.ht, 'alice', 'new password', {
      logoutDevices: false,
    });
    await db.exec(`
      CREATE TRIGGER refuse_auth_fixture BEFORE INSERT ON facade_records
      BEGIN SELECT RAISE(ABORT, 'fixture refused auth append'); END
    `);
    await assertRejects(
      () => emit(now + 1),
      Error,
      'fixture refused auth append',
    );
    await db.exec('DROP TRIGGER refuse_auth_fixture');
    const retried = await emit(now + 2);
    assert(retried);
    assertEquals(retried.sequence, 2);
    assertEquals(await emit(now + 3), null);
  } finally {
    await f.close();
  }
});

Deno.test('request authority reads once within a request and afresh outside it', async () => {
  const f = await fixture();
  const query = Conn.prototype.query;
  let pairingReads = 0;
  let grantReads = 0;
  try {
    const { tenant } = await f.guarded({
      replicatecredentials: true,
      allowstaleauth: true,
      authmaxstalehours: 0,
    });
    Conn.prototype.query = function countAuthorityReads(sql, values) {
      if (
        sql ===
          "SELECT * FROM facade_pairings WHERE side='facade' AND state='paired'"
      ) pairingReads++;
      if (
        sql ===
          "SELECT state,grant_json FROM facade_pairings WHERE id=? AND side='facade'"
      ) grantReads++;
      return query.call(this, sql, values);
    };
    const read = () => tenant.tx(async () => {});
    await runAuthRequest(async function readSeveralTimes() {
      await read();
      await Promise.all([read(), read()]);
      assertEquals([pairingReads, grantReads], [1, 1]);
    });
    await runAuthRequest(read);
    await read();
    await read();
    assertEquals([pairingReads, grantReads], [4, 4]);
  } finally {
    Conn.prototype.query = query;
    await f.close();
  }
});

for (const outcome of ['committed', 'failed'] as const) {
  Deno.test(`request authority bypasses held native publication and resumes after ${outcome} commit`, async () => {
    // An intentionally held commit permit must not be drained by a checkpoint.
    const f = await fixture(true, false, Number.MAX_SAFE_INTEGER);
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const installed = Promise.withResolvers<void>();
    const finishInstall = Promise.withResolvers<void>();
    let applying: Promise<boolean> | undefined;
    try {
      const account = await f.emit();
      await f.journal.receive('home', [account]);
      await f.receiver.apply(f.journal, account);
      const record = await f.nextOwner(false);
      const server = await f.edge.server();
      const tenantDb = await f.edge.tenant('logical.test');
      const { tenant } = await f.guarded({
        replicatecredentials: true,
        allowstaleauth: true,
        authmaxstalehours: 0,
      });
      const failure = new Error('test commit refused');
      const owners = new OwnerControls(
        {
          ...server,
          tx: (fn, options) =>
            server.tx(async function holdCommit(conn) {
              // First enrolled permit runs inside the authority owner's permit.
              conn.admit(Object.assign(() => {}, {
                permits: [{
                  async run<T>(commit: () => Promise<T>) {
                    if (outcome === 'failed') {
                      entered.resolve();
                      await release.promise;
                      throw failure;
                    }
                    const value = await commit();
                    entered.resolve();
                    await release.promise;
                    return value;
                  },
                }],
              }));
              return await fn(conn);
            }, options),
        },
        {
          ...tenantDb,
          tx: async (fn, options) => {
            installed.resolve();
            await finishInstall.promise;
            return await tenantDb.tx(fn, options);
          },
        },
        f.fp,
        f.node,
      );
      const active = f.fp.active.bind(f.fp);
      let reads = 0;
      f.fp.active = function countPairingReads() {
        reads++;
        return active();
      };
      const login = (deviceId: string) =>
        loginUser(tenant, {
          localpart: 'alice',
          password: 'pw',
          deviceId,
          refresh: false,
        });
      await runAuthRequest(async function checkPublication() {
        await login('before');
        await login('cached');
        assertEquals(reads, 1);
        applying = owners.apply(f.journal, record);
        applying.catch(entered.reject);
        await bounded(entered.promise);
        reads = 0; // Exclude the writer's own pairing read.
        if (outcome === 'committed') {
          const [row] = await server.query(
            'SELECT revision FROM facade_owner_activation WHERE pairing=?',
            [f.bundle.id],
          );
          assertEquals(row.revision, 2);
          await assertRejects(() => login('during'), MatrixError);
          assertEquals(reads, 1);
          release.resolve();
          await bounded(installed.promise);
          await assertRejects(() => login('mixed'), MatrixError);
          assertEquals(reads, 2);
          assertEquals(
            await tenantDb.query(
              "SELECT device_id FROM devices WHERE device_id IN ('during','mixed')",
            ),
            [],
          );
        } else {
          await login('while-pending');
          assertEquals(reads, 1);
          release.resolve();
          await assertRejects(() => applying!, Error, failure.message);
          await login('after-failure');
          const recovered = reads;
          await login('cached-again');
          assertEquals(reads, recovered);
        }
      });
    } finally {
      release.resolve();
      finishInstall.resolve();
      await applying?.catch(() => {});
      await f.close();
    }
  });
}

for (const stage of ['absent', 'server-installed'] as const) {
  Deno.test(`AUTHFLAKE: ${stage} ownership blocks auth until both files are installed`, async () => {
    const f = await fixture(false);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let installing: Promise<boolean> | undefined;
    try {
      const auth = await f.emit();
      await f.journal.receive('home', [auth]);
      if (stage === 'server-installed') {
        const tenant = await f.edge.tenant('logical.test');
        const owner = new OwnerControls(
          await f.edge.server(),
          {
            ...tenant,
            tx: async (fn, options) => {
              entered.resolve();
              await release.promise;
              return await tenant.tx(fn, options);
            },
          },
          f.fp,
          f.node,
        );
        installing = owner.apply(f.journal, f.owner);
        installing.catch(entered.reject);
        await bounded(entered.promise);
      }
      const observations = new FacadeObservations();
      const pending = observations.applied(auth.stream).catch((error) => error);
      const error = await assertRejects(
        () => f.receiver.apply(f.journal, auth),
        MatrixError,
        'ownership control unavailable',
      );
      const event = facadeFailure('inbox ' + auth.stream, error, {
        peer: 'home',
        ...auth,
        after: 0,
      });
      observations.accept(event);
      assertEquals(event.kind, 'blocked');
      assertEquals(error instanceof VerificationUnavailable, true);
      assertEquals(error.status, 503);
      assertEquals(
        (await f.journal.heads('home', 'in', auth)).applied.sequence,
        0,
      );
      assertEquals(
        await (await f.edge.server()).query('SELECT * FROM facade_scopes'),
        [],
      );
      assertEquals(
        await (await f.edge.tenant('logical.test')).query(
          'SELECT * FROM users',
        ),
        [],
      );
      release.resolve();
      if (installing) await bounded(installing);
      else await f.owners.apply(f.journal, f.owner);
      assertEquals(await f.receiver.apply(f.journal, auth), true);
      observations.accept({ kind: 'applied', peer: 'home', record: auth });
      assertEquals(await pending, auth);
      assertEquals(
        (await f.journal.heads('home', 'in', auth)).applied.hash,
        auth.hash,
      );
      assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), true);
    } finally {
      release.resolve();
      await installing?.catch(() => {});
      await f.close();
    }
  });
}

Deno.test('AUTHFLAKE: an installing key roster blocks auth without changing the enrolled grant', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let installing: Promise<boolean> | undefined;
  const apply = f.journal.apply.bind(f.journal);
  try {
    const server = await f.edge.server();
    const keys = new FacadeKeys(
      server,
      f.node.signer(),
      f.node.publicKey,
      f.fp,
    );
    const roster = await exportKeyRoster(
      f.home,
      f.ht,
      'edge_a',
      f.bundle.id,
      (_id, document) => keys.cosign(document),
    );
    await f.journal.receive('home', [roster]);
    const auth = await f.emit();
    await f.journal.receive('home', [auth]);
    const grant = await f.fp.active();
    // FacadeKeys enters changeSigningAuthority before this existing callback.
    f.journal.apply = async (...args) => {
      if (args[1].stream === 'control') {
        entered.resolve();
        await release.promise;
      }
      return await apply(...args);
    };
    installing = keys.apply(f.journal, roster);
    installing.catch(entered.reject);
    await bounded(entered.promise);
    const error = await assertRejects(
      () => f.receiver.apply(f.journal, auth),
      VerificationUnavailable,
      'facade verification authority changed',
    );
    assertEquals(facadeFailure('inbox ' + auth.stream, error).kind, 'blocked');
    assertEquals(await f.fp.active(), grant);
    assertEquals(
      (await f.journal.heads('home', 'in', auth)).applied.sequence,
      0,
    );
    assertEquals(
      await (await f.edge.tenant('logical.test')).query('SELECT * FROM users'),
      [],
    );
    release.resolve();
    assertEquals(await bounded(installing), true);
    assertEquals(await f.fp.active(), grant);
    assertEquals(await f.receiver.apply(f.journal, auth), true);
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), true);
  } finally {
    release.resolve();
    await installing?.catch(() => {});
    f.journal.apply = apply;
    await f.close();
  }
});

Deno.test('local auth clock observations cannot abort an imported authority commit', async () => {
  const f = await fixture();
  const release = Promise.withResolvers<void>();
  let importing: Promise<void> | undefined;
  try {
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    const next = await f.emit();
    const view =
      (next.payload as { signed: { body: AccountAuth } }).signed.body;
    const db = await f.edge.tenant('logical.test');
    const [original] = await db.query(
      'SELECT checked_ms FROM account_auth_snapshots WHERE localpart=?',
      ['alice'],
    );
    const binding = {
      pairing: f.bundle.id,
      grantRevision: 1,
      ownerRevision: 1,
    };
    const settings = { allowstaleauth: true, authmaxstalehours: 0 };
    const now = Math.max(Number(original.checked_ms), view.capturedMs) + 1;
    const prepared = Promise.withResolvers<void>();
    let attempts = 0;
    importing = db.tx(async (conn) => {
      attempts++;
      await installAccountAuth(conn, view);
      prepared.resolve();
      await release.promise;
    });
    // Observe a rejection before the test task releases the real writer.
    importing.catch((error) => prepared.reject(error));
    await prepared.promise;
    let admissionError: unknown;
    try {
      await db.tx((conn) =>
        requireAccountAuth(conn, 'alice', binding, settings, true, true, now)
      );
    } catch (error) {
      admissionError = error;
    } finally {
      release.resolve();
      await importing;
    }
    assertEquals(
      admissionError,
      undefined,
      'a held complete auth cut remains usable during import',
    );
    assertEquals(
      attempts,
      1,
      'local clock observation must not invalidate the imported authority writer',
    );
    const [after] = await db.query(
      'SELECT checked_ms FROM account_auth_snapshots WHERE localpart=?',
      ['alice'],
    );
    assertEquals(
      Number(after.checked_ms),
      Math.max(Number(original.checked_ms), view.capturedMs),
    );
    await assertRejects(
      () =>
        db.tx((conn) =>
          requireAccountAuth(
            conn,
            'alice',
            binding,
            settings,
            true,
            true,
            now - 1,
          )
        ),
      MatrixError,
      'authentication snapshot unavailable',
    );
    // A pre-upgrade request observation remains a floor even when it is newer
    // than the independently persisted local counter.
    await db.execute(
      'UPDATE account_auth_snapshots SET checked_ms=? WHERE localpart=?',
      [now + 2, 'alice'],
    );
    await assertRejects(
      () =>
        db.tx((conn) =>
          requireAccountAuth(
            conn,
            'alice',
            binding,
            settings,
            true,
            true,
            now + 1,
          )
        ),
      MatrixError,
      'authentication snapshot unavailable',
    );
    await f.edge.close();
    const reopened = await f.open('edge');
    try {
      const cold = await reopened.tenant('logical.test');
      await assertRejects(
        () =>
          cold.tx((conn) =>
            requireAccountAuth(
              conn,
              'alice',
              binding,
              settings,
              true,
              true,
              now - 1,
            )
          ),
        MatrixError,
        'authentication snapshot unavailable',
      );
      await cold.tx((conn) =>
        requireAccountAuth(
          conn,
          'alice',
          binding,
          settings,
          true,
          true,
          now + 2,
        )
      );
    } finally {
      await reopened.close();
    }
  } finally {
    release.resolve();
    await importing?.catch(() => {});
    await f.close();
  }
});

Deno.test('auth clock retries only a refused optional transaction', async () => {
  const events: string[] = [];
  const pressure = new StoragePressureError();
  const result = await withAccountAuthClock(function lookup(attempt) {
    events.push(attempt.persist ? 'write attempt' : 'read attempt');
    attempt.settled = (persisted) => events.push(`persisted: ${persisted}`);
    return attempt.persist
      ? Promise.reject(pressure)
      : Promise.resolve('authorized');
  });
  assertEquals(result, 'authorized');
  assertEquals(events, [
    'write attempt',
    'persisted: false',
    'read attempt',
    'persisted: false',
  ]);

  let attempts = 0;
  assertEquals(
    await assertRejects(() =>
      withAccountAuthClock(function revoke(attempt) {
        attempts++;
        attempt.settled = () => events.push('unexpected observation');
        attempt.required = true;
        return Promise.reject(pressure);
      })
    ),
    pressure,
  );
  assertEquals(attempts, 1);
  assertEquals(events.length, 4);
});

Deno.test('facade auth under pressure retains the observed clock and requires predecessor revocation', async () => {
  const f = await fixture(true, true);
  const clock = Date.now;
  try {
    const record = await f.emit();
    await f.journal.receive('home', [record]);
    await f.receiver.apply(f.journal, record);
    const { tenant } = await f.guarded({
      replicatecredentials: true,
      allowstaleauth: true,
      authmaxstalehours: 0,
    });
    const retained = await loginUser(tenant, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'retained',
      refresh: false,
    });
    const original = await loginUser(tenant, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'rotation',
      refresh: true,
    });
    const replacement = await consumeRefreshToken(
      tenant,
      original.refreshToken!,
    );
    const db = await f.edge.tenant('logical.test');
    const counter = async () =>
      Number(
        (await db.query(
          'SELECT value FROM counters WHERE name=?',
          ['account_auth_checked:alice'],
        ))[0].value,
      );
    const before = await counter();
    const advanced = Math.max(before, clock()) + 100;
    Date.now = () => advanced;
    f.refuseWrites(new Error('not storage pressure'));
    await assertRejects(
      () => lookupToken(tenant, retained.accessToken),
      Error,
      'not storage pressure',
    );
    f.refuseWrites(new StoragePressureError());
    assertEquals(
      (await lookupToken(tenant, retained.accessToken))?.device_id,
      'retained',
    );
    assertEquals(await counter(), before);
    Date.now = () => advanced - 1;
    await assertRejects(
      () => lookupToken(tenant, retained.accessToken),
      MatrixError,
      'authentication snapshot unavailable',
    );
    Date.now = () => advanced;
    await assertRejects(
      () => lookupToken(tenant, replacement.accessToken),
      StoragePressureError,
    );
    await assertRejects(
      () => consumeRefreshToken(tenant, original.refreshToken!),
      StoragePressureError,
    );
    assertEquals(await counter(), before);
    f.refuseWrites();
    assertEquals(
      (await lookupToken(tenant, replacement.accessToken))?.device_id,
      'rotation',
    );
    assertEquals(
      await counter(),
      advanced,
      'persist the observed floor even at equal time',
    );
    const revoked = await assertRejects(
      () => consumeRefreshToken(tenant, original.refreshToken!),
      MatrixError,
    );
    assertEquals([revoked.status, revoked.errcode], [401, 'M_UNKNOWN_TOKEN']);
  } finally {
    Date.now = clock;
    await f.close();
  }
});

Deno.test('irreversible deactivation refuses login even when a captured auth cut is superseded', async () => {
  const f = await fixture();
  try {
    await deactivateUser(f.ht, 'alice');
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    const guarded = await f.guarded({
      replicatecredentials: true,
      allowstaleauth: true,
      authmaxstalehours: 0,
    });
    const captured = await guarded.ingress.prepare();
    const stale = await openTenant(f.edge, 'logical.test', {
      ingress: captured,
    });
    const next = await f.emit();
    await f.journal.receive('home', [next]);
    await f.receiver.apply(f.journal, next);
    const failure = await assertRejects(() =>
      loginUser(stale, {
        localpart: 'alice',
        password: 'pw',
        deviceId: 'deactivated',
        refresh: true,
      }), MatrixError);
    assertEquals(failure.status, 403);
    assertEquals(failure.errcode, 'M_FORBIDDEN');
    assertEquals(
      await (await f.edge.tenant('logical.test')).query(
        'SELECT token FROM access_tokens',
      ),
      [],
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade session owner hard-logs out only an activated retired predecessor after the matching restore seal', async function retiredSessionResponse() {
  const f = await fixture();
  try {
    const db = await f.edge.tenant('logical.test');
    const refreshToken = 'retired-refresh';
    const refreshHash = await hashToken(refreshToken);
    await db.tx(async function retainFixtureSessions(conn) {
      const [control] = await conn.query(
        'SELECT signed_json FROM facade_owner_controls WHERE pairing=?',
        [f.bundle.id],
      );
      const signed = JSON.parse(String(control.signed_json));
      signed.body.retiredEdgeIncarnations = ['old-edge'];
      // Model the output of the signed control installer, not raw ingress.
      await conn.execute(
        'UPDATE facade_owner_controls SET signed_json=? WHERE pairing=?',
        [canonicalJson(signed), f.bundle.id],
      );
      for (
        const [hash, node, incarnation] of [
          ['retired', f.node.node, 'old-edge'],
          ['unproved', f.node.node, 'unproved-edge'],
          ['live-home', 'home', signed.body.nodes[0].incarnation],
        ]
      ) {
        await conn.execute(
          "INSERT INTO session_authority VALUES(?,?,?,'alice',NULL,NULL,'[]',0,NULL,NULL,1)",
          [hash, node, incarnation],
        );
      }
      await conn.execute(
        "INSERT INTO session_authority VALUES(?,?,?,'alice',NULL,NULL,'[]',1,?,NULL,1)",
        [refreshHash, f.node.node, 'old-edge', 'old-access'],
      );
      await recordRefreshReplacement(conn, refreshHash, 'next', 'next-access');
    });
    const server = await f.edge.server();
    const { ingress, tenant } = await f.guarded({
      replicatecredentials: true,
      allowstaleauth: true,
      authmaxstalehours: 0,
    });
    for (const sealed of [null, 'other-pairing', f.bundle.id]) {
      if (sealed !== null) {
        // Model the durable result of Pairings.complete for this cut.
        await server.tx(async function installFixtureSeal(conn) {
          await conn.execute('DELETE FROM facade_restore_seal');
          await conn.execute(
            'INSERT INTO facade_restore_seal(singleton,replacement) VALUES(1,?)',
            [sealed],
          );
        });
      }
      const prepared = await ingress.prepare();
      for (const hash of ['retired', 'unproved', 'live-home']) {
        const error = await assertRejects(
          () =>
            db.tx((conn) =>
              prepared.check(conn, {
                kind: 'session',
                hash,
                refresh: false,
              })
            ),
          MatrixError,
        );
        const retired = sealed === f.bundle.id && hash === 'retired';
        const body = error.responseBody();
        assertEquals(
          [error.status, error.errcode, body.soft_logout],
          retired
            ? [401, 'M_UNKNOWN_TOKEN', undefined]
            : [503, 'M_UNAVAILABLE', undefined],
        );
        if (retired) assert(!Object.hasOwn(body, 'soft_logout'));
      }
      await db.tx((conn) =>
        prepared.check(conn, {
          kind: 'session',
          hash: 'unknown',
          refresh: false,
        })
      );
      const retry = await assertRejects(
        () => consumeRefreshToken(tenant, refreshToken),
        MatrixError,
      );
      const body = retry.responseBody();
      assertEquals(
        [retry.status, retry.errcode, body.soft_logout],
        sealed === f.bundle.id
          ? [401, 'M_UNKNOWN_TOKEN', undefined]
          : [503, 'M_UNAVAILABLE', undefined],
      );
      if (sealed === f.bundle.id) assert(!Object.hasOwn(body, 'soft_logout'));
    }
  } finally {
    await f.close();
  }
});

Deno.test('facade ingress admits only an applied bound account cut and keeps unknown bearer semantics', async () => {
  const f = await fixture();
  try {
    const guarded = await f.guarded({
      replicatecredentials: true,
      allowstaleauth: true,
      authmaxstalehours: 0,
    });
    assertEquals(await lookupToken(guarded.tenant, 'unknown'), null);
    await assertRejects(
      () => verifyUserPassword(guarded.tenant, 'alice', 'pw'),
      MatrixError,
      'authentication snapshot unavailable',
    );
    const record = await f.emit();
    await f.journal.receive('home', [record]);
    await assertRejects(
      () => verifyUserPassword(guarded.tenant, 'alice', 'pw'),
      MatrixError,
      'authentication snapshot unavailable',
    );
    await f.receiver.apply(f.journal, record);
    assertEquals(await verifyUserPassword(guarded.tenant, 'alice', 'pw'), true);
    const session = await loginUser(guarded.tenant, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'outside',
      refresh: true,
    });
    assertEquals(
      (await lookupToken(guarded.tenant, session.accessToken))?.localpart,
      'alice',
    );
    const disabled = await f.guarded({
      replicatecredentials: false,
      allowstaleauth: true,
      authmaxstalehours: 0,
    });
    assertEquals(
      (await lookupToken(disabled.tenant, session.accessToken))?.localpart,
      'alice',
    );
    await assertRejects(
      () => verifyUserPassword(disabled.tenant, 'alice', 'pw'),
      MatrixError,
      'authentication snapshot unavailable',
    );
    const limited = await f.guarded({
      replicatecredentials: true,
      allowstaleauth: true,
      authmaxstalehours: 1,
    });
    await (await f.edge.tenant('logical.test')).execute(
      'UPDATE account_auth_snapshots SET captured_ms=?',
      [Date.now() - 7200000],
    );
    await assertRejects(
      () => lookupToken(limited.tenant, session.accessToken),
      MatrixError,
      'authentication snapshot unavailable',
    );
    await assertRejects(
      () => consumeRefreshToken(limited.tenant, session.refreshToken!),
      MatrixError,
      'authentication snapshot unavailable',
    );
    assertEquals(await lookupToken(limited.tenant, 'unknown'), null);
    await (await f.edge.tenant('logical.test')).execute(
      'DELETE FROM session_authority WHERE hash=?',
      [await hashToken(session.accessToken)],
    );
    await assertRejects(
      () => lookupToken(guarded.tenant, session.accessToken),
      MatrixError,
      'authentication snapshot unavailable',
    );
  } finally {
    await f.close();
  }
});

Deno.test('strict facade ingress requires live authenticated link and its full current account head, never hello contact alone', async () => {
  const f = await fixture();
  try {
    const guarded = await f.guarded({
      replicatecredentials: true,
      allowstaleauth: false,
      authmaxstalehours: 0,
    });
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    const connection = new AbortController();
    guarded.health.connected(f.bundle.id, connection.signal);
    await assertRejects(
      () => verifyUserPassword(guarded.tenant, 'alice', 'pw'),
      MatrixError,
      'authentication snapshot unavailable',
    );
    const declaration = (
      record: typeof first,
    ) => [{
      source: record.source,
      incarnation: record.incarnation,
      stream: record.stream,
      head: { sequence: record.sequence, hash: record.hash },
    }];
    guarded.health.observe(f.bundle.id, declaration(first));
    assertEquals(await verifyUserPassword(guarded.tenant, 'alice', 'pw'), true);
    const second = await f.emit();
    guarded.health.observe(f.bundle.id, declaration(second));
    // An older concurrent page may arrive late, but cannot lower the target.
    guarded.health.observe(f.bundle.id, declaration(first));
    await assertRejects(
      () => verifyUserPassword(guarded.tenant, 'alice', 'pw'),
      MatrixError,
      'authentication snapshot unavailable',
    );
    await f.journal.receive('home', [second]);
    await assertRejects(
      () => verifyUserPassword(guarded.tenant, 'alice', 'pw'),
      MatrixError,
      'authentication snapshot unavailable',
    );
    await f.receiver.apply(f.journal, second);
    assertEquals(await verifyUserPassword(guarded.tenant, 'alice', 'pw'), true);
    connection.abort();
    await assertRejects(
      () => verifyUserPassword(guarded.tenant, 'alice', 'pw'),
      MatrixError,
      'authentication snapshot unavailable',
    );
    const replacement = new AbortController();
    guarded.health.connected(f.bundle.id, replacement.signal);
    await assertRejects(
      () => verifyUserPassword(guarded.tenant, 'alice', 'pw'),
      MatrixError,
      'authentication snapshot unavailable',
    );
    guarded.health.observe(f.bundle.id, declaration(second));
    assertEquals(await verifyUserPassword(guarded.tenant, 'alice', 'pw'), true);
    replacement.abort();
  } finally {
    await f.close();
  }
});

Deno.test('auth admission reads one committed publication across preparation and journal completion', async (t) => {
  for (const completion of [false, true]) {
    await t.step(
      completion ? 'after journal completion' : 'before journal completion',
      async () => {
        const f = await fixture();
        const release = Promise.withResolvers<void>();
        let applying: Promise<boolean> | undefined;
        try {
          await loginUser(f.ht, {
            localpart: 'alice',
            password: 'pw',
            deviceId: 'home-target',
            refresh: false,
          });
          const first = await f.emit();
          await f.journal.receive('home', [first]);
          await f.receiver.apply(f.journal, first);
          const guarded = await f.guarded({
            replicatecredentials: true,
            allowstaleauth: true,
            authmaxstalehours: 0,
          });
          const session = await loginUser(guarded.tenant, {
            localpart: 'alice',
            password: 'pw',
            deviceId: 'edge-caller',
            refresh: false,
          });
          const prepared = await guarded.ingress.prepare();
          const held = await enrolledTenant(
            f.edge,
            f.fp,
            'logical.test',
            'edge_a',
            prepared,
          );
          const strict = await f.guarded({
            replicatecredentials: true,
            allowstaleauth: false,
            authmaxstalehours: 0,
          });
          const connection = new AbortController();
          strict.health.connected(f.bundle.id, connection.signal);
          const declare = (record: typeof first) => [{
            source: record.source,
            incarnation: record.incarnation,
            stream: record.stream,
            head: { sequence: record.sequence, hash: record.hash },
          }];
          strict.health.observe(f.bundle.id, declare(first));
          const strictPrepared = await strict.ingress.prepare();
          const strictHeld = await enrolledTenant(
            f.edge,
            f.fp,
            'logical.test',
            'edge_a',
            strictPrepared,
          );
          const next = await f.emit();
          await f.journal.receive('home', [next]);
          const committed = Promise.withResolvers<void>();
          const journal = new Proxy(f.journal, {
            get(target, key) {
              if (key === 'applyStaged') {
                return async (...args: Parameters<Journal['applyStaged']>) => {
                  committed.resolve();
                  await release.promise;
                  return await target.applyStaged(...args);
                };
              }
              const value = Reflect.get(target, key);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          applying = f.receiver.apply(journal, next);
          applying.catch((error) => committed.reject(error));
          await committed.promise;
          if (completion) {
            release.resolve();
            await applying;
          }
          // This is a real verified owner commit, not a fabricated newer counter.
          assertEquals(
            (await lookupToken(held, session.accessToken))?.device_id,
            'edge-caller',
          );
          assertEquals(await verifyUserPassword(held, 'alice', 'pw'), true);
          const authorization = await requireUia(held, {
            caller: '@alice:logical.test',
            token: session.accessToken,
            flows: PASSWORD_FLOWS,
            action: uiaAction('delete-device', ['home-target']),
            targets: ['home-target'],
            body: { auth: { type: 'm.login.password', password: 'pw' } },
          });
          await deleteDevices(held, 'alice', ['home-target'], authorization);
          assertEquals(
            await held.tx((tx) => tx.devices.exists('home-target', 'alice')),
            false,
          );
          assertEquals(
            (await lookupToken(held, session.accessToken))?.device_id,
            'edge-caller',
          );
          await assertRejects(
            () => lookupToken(strictHeld, session.accessToken),
            MatrixError,
            'authentication snapshot unavailable',
          );
          if (!completion) {
            await assertRejects(
              () => lookupToken(strict.tenant, session.accessToken),
              MatrixError,
              'authentication snapshot unavailable',
            );
            release.resolve();
            await applying;
          }
          strict.health.observe(f.bundle.id, declare(next));
          assertEquals(
            (await lookupToken(strict.tenant, session.accessToken))?.localpart,
            'alice',
          );
          connection.abort();
          await revokeAllTokens(f.ht, 'alice');
          const revoked = await f.emit();
          await f.journal.receive('home', [revoked]);
          await f.receiver.apply(f.journal, revoked);
          const refusal = await assertRejects(
            () => lookupToken(held, session.accessToken),
            MatrixError,
            'session authority revoked',
          );
          assertEquals(refusal.status, 401);
        } finally {
          release.resolve();
          await applying?.catch(() => {});
          await f.close();
        }
      },
    );
  }
});

Deno.test('auth snapshot owner installs only the newest received authority before completing its superseded prefix', async () => {
  const f = await fixture();
  try {
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    const older = [await f.emit(), await f.emit()];
    await deactivateUser(f.ht, 'alice');
    const latest = await f.emit();
    await f.journal.receive('home', [...older, latest]);
    const db = await f.edge.tenant('logical.test');
    const installs: number[] = [];
    const receiver = new AccountSnapshots(
      new Proxy(f.edge, {
        get(store, key) {
          if (key === 'tenant') {
            return () =>
              Promise.resolve({
                ...db,
                tx: <T>(callback: Parameters<typeof db.tx<T>>[0]) =>
                  db.tx(async (conn) => {
                    const execute = conn.execute.bind(conn);
                    conn.execute = (sql, values = []) => {
                      if (
                        sql.startsWith('INSERT INTO account_auth_snapshots(')
                      ) installs.push(Number(values[4]));
                      return execute(sql, values);
                    };
                    return await callback(conn);
                  }),
              });
          }
          const value = Reflect.get(store, key);
          return typeof value === 'function' ? value.bind(store) : value;
        },
      }),
      f.et,
      f.fp,
      f.owners,
    );
    assertEquals(await receiver.apply(f.journal, latest), true);
    const body =
      (latest.payload as { signed: { body: AccountAuth } }).signed.body;
    assertEquals(installs, [body.sourceCut]);
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
    assertEquals(
      (await f.journal.heads('home', 'in', latest)).applied.sequence,
      latest.sequence,
    );
    for (const record of [...older, latest]) {
      assertEquals(
        (await f.journal.result('home', 'in', record, record)) !== null,
        true,
      );
    }
  } finally {
    await f.close();
  }
});

Deno.test('auth freshness completes without adopting an unrelated held tenant projection', async () => {
  const f = await fixture();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let applying: Promise<boolean> | undefined;
  try {
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    const db = await f.edge.tenant('logical.test');
    const unrelated = await db.tx(recordTenantProjection);
    const fresh = await f.emit();
    await f.journal.receive('home', [fresh]);
    setTenantProjector(async () => {
      entered.resolve();
      await release.promise;
    });
    applying = f.receiver.apply(f.journal, fresh);
    assertEquals(
      await bounded(Promise.race([
        applying.then(() => 'applied'),
        entered.promise.then(() => 'unrelated projection'),
      ])),
      'applied',
    );
    assertEquals(await pendingTenantProjection(db), unrelated);
    assertEquals(
      (await f.journal.heads('home', 'in', fresh)).applied.sequence,
      fresh.sequence,
    );
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), true);
  } finally {
    release.resolve();
    await applying?.catch(() => {});
    setTenantProjector(undefined);
    await f.close();
  }
});

Deno.test('auth projection obligation: freshness replay does not adopt later unrelated work', async () => {
  const f = await fixture();
  try {
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    const fresh = await f.emit();
    await f.journal.receive('home', [fresh]);
    const interrupted = new Proxy(f.journal, {
      get(journal, key) {
        if (key === 'applyStaged') {
          return () => Promise.reject(new Error('lost freshness ACK'));
        }
        const value = Reflect.get(journal, key);
        return typeof value === 'function' ? value.bind(journal) : value;
      },
    });
    await assertRejects(
      () => f.receiver.apply(interrupted, fresh),
      Error,
      'lost freshness ACK',
    );
    const db = await f.edge.tenant('logical.test');
    const later = await db.tx(recordTenantProjection);
    let projections = 0;
    setTenantProjector(() => {
      projections++;
      return Promise.resolve();
    });
    assertEquals(await f.receiver.apply(f.journal, fresh), true);
    assertEquals(projections, 0, 'freshness replay owns no later projection');
    assertEquals(await pendingTenantProjection(db), later);
  } finally {
    setTenantProjector(undefined);
    await f.close();
  }
});

Deno.test('review projection: completed production auth projection replays its lost ACK without waiting for newer tenant work', async () => {
  const f = await fixture();
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const invoked = Promise.withResolvers<void>();
  let blocker: Promise<void> | undefined;
  let applying: Promise<boolean> | undefined;
  try {
    setTenantProjector(projectTenant);
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    await deactivateUser(f.ht, 'alice');
    const changed = await f.emit();
    await f.journal.receive('home', [changed]);
    const interrupted = new Proxy(f.journal, {
      get(journal, key) {
        if (key === 'applyStaged') {
          return () => Promise.reject(new Error('lost projected ACK'));
        }
        const value = Reflect.get(journal, key);
        return typeof value === 'function' ? value.bind(journal) : value;
      },
    });
    await assertRejects(
      () => f.receiver.apply(interrupted, changed),
      Error,
      'lost projected ACK',
    );
    const db = await f.edge.tenant('logical.test');
    assertEquals(
      await pendingTenantProjection(db),
      0,
      'production projection completed before the lost ACK',
    );
    const later = await db.tx(recordTenantProjection);
    blocker = withProjectionLock(f.edge, async () => {
      held.resolve();
      await release.promise;
    });
    await bounded(held.promise);
    setTenantProjector((...args: Parameters<typeof projectTenant>) => {
      invoked.resolve();
      return projectTenant(...args);
    });
    applying = f.receiver.apply(f.journal, changed);
    assertEquals(
      await bounded(Promise.race([
        applying.then(() => 'ack'),
        invoked.promise.then(() => 'newer projection'),
      ])),
      'ack',
      'completed receipt must not invoke or queue behind newer projection',
    );
    assertEquals(await applying, true);
    assertEquals(
      (await f.journal.heads('home', 'in', changed)).applied.sequence,
      changed.sequence,
    );
    assertEquals(
      await pendingTenantProjection(db),
      later,
      'replay must leave unrelated work pending',
    );
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
  } finally {
    release.resolve();
    await blocker;
    await applying?.catch(() => {});
    setTenantProjector(undefined);
    await f.close();
  }
});

Deno.test('auth publication retains its semantic projection across tenant-only completion and exact replay', async () => {
  const f = await fixture();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let applying: Promise<boolean> | undefined;
  try {
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    await deactivateUser(f.ht, 'alice');
    const changed = await f.emit();
    await f.journal.receive('home', [changed]);
    let projections = 0;
    setTenantProjector(() => {
      projections++;
      return Promise.resolve();
    });
    const interrupted = new Proxy(f.journal, {
      get(journal, key) {
        if (key === 'applyStaged') {
          return () => Promise.reject(new Error('after tenant publication'));
        }
        const value = Reflect.get(journal, key);
        return typeof value === 'function' ? value.bind(journal) : value;
      },
    });
    await assertRejects(
      () => f.receiver.apply(interrupted, changed),
      Error,
      'after tenant publication',
    );
    assertEquals(projections, 1);
    const db = await f.edge.tenant('logical.test');
    const retained = await pendingTenantProjection(db);
    assertEquals(retained > 0, true);
    setTenantProjector(async () => {
      entered.resolve();
      await release.promise;
    });
    let completed = false;
    applying = f.receiver.apply(f.journal, changed).then((result) => {
      completed = true;
      return result;
    });
    await bounded(entered.promise);
    assertEquals(completed, false);
    assertEquals(
      (await f.journal.heads('home', 'in', changed)).applied.sequence,
      first.sequence,
    );
    assertEquals(await pendingTenantProjection(db), retained);
    release.resolve();
    assertEquals(await bounded(applying), true);
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
    assertEquals(
      (await f.journal.heads('home', 'in', changed)).applied.sequence,
      changed.sequence,
    );
  } finally {
    release.resolve();
    await applying?.catch(() => {});
    setTenantProjector(undefined);
    await f.close();
  }
});

Deno.test('an invalid newer auth snapshot cannot conceal an earlier valid deactivation', async () => {
  const f = await fixture();
  try {
    const earlier = await f.emit();
    await deactivateUser(f.ht, 'alice');
    const deactivated = await f.emit();
    const payload = structuredClone(deactivated.payload) as {
      signed: { body: AccountAuth };
    };
    payload.signed.body.capturedMs++;
    const invalid = await new Journal(await f.home.server(), LINK_SUPPORTED)
      .append('edge_a', {
        source: 'home',
        incarnation: f.bundle.id,
        stream: deactivated.stream,
        type: 'account-auth',
        version: 1,
        operationId: 'invalid-newer-snapshot',
        payload,
      });
    await f.journal.receive('home', [earlier, deactivated, invalid]);
    assertEquals(await f.receiver.apply(f.journal, deactivated), true);
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
    assertEquals(
      (await f.journal.heads('home', 'in', deactivated)).applied.sequence,
      deactivated.sequence,
    );
    await assertRejects(
      () => f.receiver.apply(f.journal, invalid),
      LinkError,
      'invalid home account auth signature',
    );
    assertEquals(
      (await f.journal.heads('home', 'in', deactivated)).applied.sequence,
      deactivated.sequence,
    );
  } finally {
    await f.close();
  }
});

Deno.test('malformed signed authority tails cannot conceal a valid deactivation prefix', async (t) => {
  for (
    const malformed of [
      'null fact',
      'unknown kind',
      'null session',
      'unknown source',
      'missing dependency',
      'invalid localpart',
      'overlong localpart',
    ]
  ) {
    await t.step(malformed, async () => {
      const f = await fixture();
      try {
        await deactivateUser(f.ht, 'alice');
        const deactivated = await f.emit();
        const payload = structuredClone(deactivated.payload) as {
          after: number;
          signed: { body: AccountAuth; signature: string };
        };
        payload.after = payload.signed.body.sourceCut;
        payload.signed.body.sourceCut++;
        payload.signed.body.revision++;
        if (malformed === 'invalid localpart') {
          payload.signed.body.localpart = 'bad:account';
        }
        if (malformed === 'overlong localpart') {
          payload.signed.body.localpart = 'a'.repeat(256);
        }
        const authority = payload.signed.body.authority;
        if (malformed === 'null fact') {
          (authority.facts as unknown[]).push(null);
        }
        if (malformed === 'unknown kind') {
          (authority.facts as unknown[]).push({ kind: 'unknown' });
        }
        if (malformed === 'null session') {
          (authority.sessions as unknown[]).push(null);
        }
        const source = authority.facts[0];
        if (malformed === 'unknown source') {
          authority.facts.push({
            ...source,
            node: 'unselected',
            seq: source.seq + 1,
            id: canonicalJson([
              'unselected',
              source.incarnation,
              source.seq + 1,
            ]),
          });
        }
        if (malformed === 'missing dependency') {
          authority.sessions.push({
            hash: 'a'.repeat(64),
            node: source.node,
            incarnation: source.incarnation,
            localpart: 'alice',
            deviceId: 'missing',
            deviceIncarnation: 'missing',
            barriers: [],
            refresh: false,
            accessHash: null,
            nextHash: null,
            revision: 1,
          });
        }
        payload.signed.signature = await f.ht.signer().sign(
          canonicalJson(payload.signed.body),
        );
        const invalid = await new Journal(await f.home.server(), LINK_SUPPORTED)
          .append('edge_a', {
            source: 'home',
            incarnation: f.bundle.id,
            stream: deactivated.stream,
            type: 'account-auth',
            version: 1,
            operationId: 'malformed-signed-tail',
            payload,
          });
        await f.journal.receive('home', [deactivated, invalid]);
        assertEquals(await f.receiver.apply(f.journal, deactivated), true);
        assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
        assertEquals(
          (await f.journal.heads('home', 'in', deactivated)).applied.sequence,
          deactivated.sequence,
        );
        assertEquals(
          await f.journal.result('home', 'in', invalid, invalid),
          null,
        );
        await assertRejects(
          () => f.receiver.apply(f.journal, invalid),
          LinkError,
          malformed.endsWith('localpart')
            ? 'invalid account localpart'
            : 'invalid session authority cut',
        );
        assertEquals(
          (await f.journal.heads('home', 'in', deactivated)).applied.sequence,
          deactivated.sequence,
        );
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('interrupted coalesced auth installation resumes its admitted prefix before a later received tail', async () => {
  const f = await fixture();
  try {
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    const older = await f.emit();
    await deactivateUser(f.ht, 'alice');
    const newest = await f.emit();
    await f.journal.receive('home', [older, newest]);
    const interrupted = new Proxy(f.journal, {
      get(journal, key) {
        if (key === 'applyStaged') {
          return () =>
            Promise.reject(new Error('prefix completion interrupted'));
        }
        const value = Reflect.get(journal, key);
        return typeof value === 'function' ? value.bind(journal) : value;
      },
    });
    await assertRejects(
      () => f.receiver.apply(interrupted, newest),
      Error,
      'prefix completion interrupted',
    );
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
    assertEquals(
      (await f.journal.heads('home', 'in', newest)).applied.sequence,
      first.sequence,
    );
    const later = await f.emit();
    await f.journal.receive('home', [later]);
    assertEquals(await f.receiver.apply(f.journal, later), true);
    assertEquals(
      (await f.journal.heads('home', 'in', newest)).applied.sequence,
      newest.sequence,
    );
    assertEquals(
      (await f.journal.pending('home', newest)).map((record) =>
        record.sequence
      ),
      [later.sequence],
    );
    assertEquals(await f.receiver.apply(f.journal, later), true);
    assertEquals(
      (await f.journal.heads('home', 'in', newest)).applied.sequence,
      later.sequence,
    );
  } finally {
    await f.close();
  }
});

Deno.test('auth publication rolls back with installation and survives cold loss of the server ACK', async () => {
  const f = await fixture();
  let cold: Awaited<ReturnType<typeof f.open>> | undefined;
  try {
    const record = await f.emit();
    await f.journal.receive('home', [record]);
    const db = await f.edge.tenant('logical.test');
    const rollback = new AccountSnapshots(
      new Proxy(f.edge, {
        get(store, key) {
          if (key === 'tenant') {
            return () =>
              Promise.resolve({
                ...db,
                tx: <T>(callback: Parameters<typeof db.tx<T>>[0]) =>
                  db.tx(async (conn) => {
                    await callback(conn);
                    throw new Error('before tenant commit');
                  }),
              });
          }
          const value = Reflect.get(store, key);
          return typeof value === 'function' ? value.bind(store) : value;
        },
      }),
      f.et,
      f.fp,
      f.owners,
    );
    await assertRejects(
      () => rollback.apply(f.journal, record),
      Error,
      'before tenant commit',
    );
    assertEquals(await db.query('SELECT * FROM account_auth_snapshots'), []);
    assertEquals(await db.query('SELECT * FROM account_auth_publications'), []);
    const interrupted = new Proxy(f.journal, {
      get(journal, key) {
        if (key === 'applyStaged') {
          return () => Promise.reject(new Error('after tenant publication'));
        }
        const value = Reflect.get(journal, key);
        return typeof value === 'function' ? value.bind(journal) : value;
      },
    });
    await assertRejects(
      () => f.receiver.apply(interrupted, record),
      Error,
      'after tenant publication',
    );
    assertEquals(
      (await f.journal.heads('home', 'in', record)).applied.sequence,
      0,
    );
    await f.edge.close();
    cold = await f.open('edge');
    const fp = new Pairings(
      await cold.server(),
      f.node.signer(),
      f.node.publicKey,
      'b'.repeat(64),
      f.node,
    );
    const ingress = new FacadeAuth(
      await cold.server(),
      fp,
      f.node,
      new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
      {
        replicatecredentials: true,
        allowstaleauth: true,
        authmaxstalehours: 0,
      },
    );
    const tenant = await enrolledTenant(
      cold,
      fp,
      'logical.test',
      'edge_a',
      ingress,
    );
    assertEquals(await verifyUserPassword(tenant, 'alice', 'pw'), true);
    const journal = new Journal(await cold.server(), LINK_SUPPORTED);
    const owners = new OwnerControls(
      await cold.server(),
      await cold.tenant('logical.test'),
      fp,
      f.node,
    );
    const receiver = new AccountSnapshots(cold, tenant, fp, owners);
    assertEquals(await receiver.apply(journal, record), true);
    assertEquals(
      (await journal.heads('home', 'in', record)).applied.sequence,
      record.sequence,
    );
    assertEquals(await verifyUserPassword(tenant, 'alice', 'pw'), true);
    assertEquals(
      (await (await cold.tenant('logical.test')).query(
        'SELECT * FROM account_auth_publications',
      )).length,
      1,
    );
  } finally {
    await cold?.close();
    await f.close();
  }
});

Deno.test('facade prepared admission fences a tenant control or source cut changing before its transaction', async () => {
  const f = await fixture();
  try {
    const record = await f.emit();
    await f.journal.receive('home', [record]);
    await f.receiver.apply(f.journal, record);
    const guarded = await f.guarded({
      replicatecredentials: true,
      allowstaleauth: true,
      authmaxstalehours: 0,
    });
    const prepared = await guarded.ingress.prepare();
    const db = await f.edge.tenant('logical.test');
    await db.execute(
      'UPDATE account_auth_snapshots SET source_cut=source_cut+1',
    );
    await assertRejects(
      () =>
        db.tx((conn) =>
          prepared.check(conn, { kind: 'password', localpart: 'alice' })
        ),
      MatrixError,
      'authentication snapshot unavailable',
    );
    await db.execute(
      'UPDATE account_auth_snapshots SET source_cut=source_cut-1',
    );
    await db.execute('UPDATE facade_owner_activation SET revision=revision+1');
    await assertRejects(
      () =>
        db.tx((conn) =>
          prepared.check(conn, { kind: 'password', localpart: 'alice' })
        ),
      MatrixError,
      'authentication snapshot unavailable',
    );
  } finally {
    await f.close();
  }
});

Deno.test('permissive auth retains the prior complete snapshot while a successor is pending but cannot consume an unACKed tenant cut', async () => {
  const f = await fixture();
  try {
    const first = await f.emit();
    await f.journal.receive('home', [first]);
    await f.receiver.apply(f.journal, first);
    const guarded = await f.guarded({
      replicatecredentials: true,
      allowstaleauth: true,
      authmaxstalehours: 0,
    });
    const second = await f.emit();
    await f.journal.receive('home', [second]);
    await (await f.edge.server()).execute(
      'UPDATE facade_scopes SET ready=0,pending_hash=? WHERE scope=?',
      [second.hash, second.stream],
    );
    assertEquals(await verifyUserPassword(guarded.tenant, 'alice', 'pw'), true);
    await (await f.edge.tenant('logical.test')).execute(
      'UPDATE account_auth_snapshots SET source_cut=source_cut+1',
    );
    await assertRejects(
      () => verifyUserPassword(guarded.tenant, 'alice', 'pw'),
      MatrixError,
      'authentication snapshot unavailable',
    );
  } finally {
    await f.close();
  }
});

Deno.test('auth health binds asynchronous reconciliation evidence to its original live connection generation', () => {
  for (const notify of ['websocket', 'sse']) {
    const health = new AuthLinkHealth({ notify, pollseconds: 2 });
    const first = new AbortController(), second = new AbortController();
    const scope = 'auth:@a:logical.test';
    const head = { sequence: 1, hash: 'a'.repeat(64) };
    const declaration = [{
      source: 'home',
      incarnation: 'pair',
      stream: scope,
      head,
    }];
    const beforeAnyConnection = health.reconciliation();
    health.connected('pair', first.signal);
    beforeAnyConnection('pair', declaration);
    assertEquals(health.ready('pair', scope, head), false);
    health.observe('pair', declaration);
    assertEquals(health.ready('pair', scope, head), true);
    const delayed = health.reconciliation();
    first.abort();
    health.connected('pair', second.signal);
    delayed('pair', declaration);
    assertEquals(health.ready('pair', scope, head), false);
    // A delayed older-generation page still raises the monotone required head.
    const next = { sequence: 2, hash: 'b'.repeat(64) };
    delayed('pair', [{ ...declaration[0], head: next }]);
    health.observe('pair', declaration);
    assertEquals(health.ready('pair', scope, next), false);
    health.observe('pair', [{ ...declaration[0], head: next }]);
    assertEquals(health.ready('pair', scope, next), true);
    // Duplicate connection notification cannot erase or reset this generation.
    health.connected('pair', second.signal);
    assertEquals(health.ready('pair', scope, next), true);
    second.abort();
    assertEquals(health.ready('pair', scope, next), false);
  }
});

Deno.test('poll delivery health window spans two configured cadences', function pollDeliveryWindow() {
  assertEquals(pollDeliveryWindowMs(1), 2000);
  assertEquals(pollDeliveryWindowMs(5), 10000);
});

Deno.test('poll delivery health tolerates one missed cadence and expires at the second', function pollDeliveryExpiry() {
  const health = new AuthLinkHealth({ notify: 'poll', pollseconds: 1 });
  const clock = performance.now;
  let now = 100;
  performance.now = () => now;
  try {
    health.reconciled('pair');
    now = 1101;
    assertEquals(health.canDeliver('pair'), true, 'past one poll cadence');
    assertEquals(health.canDeliver('other-pair'), false);
    now = 2099;
    assertEquals(health.canDeliver('pair'), true);
    now = 2100;
    assertEquals(
      health.canDeliver('pair'),
      false,
      'two cadences without contact',
    );
  } finally {
    performance.now = clock;
  }
});

Deno.test('poll auth health uses configured reconciliation cadence and authenticates every declaration identity', () => {
  const health = new AuthLinkHealth({ notify: 'poll', pollseconds: 2 });
  const head = { sequence: 1, hash: 'a'.repeat(64) };
  const declaration = [{
    source: 'home',
    incarnation: 'pair',
    stream: 'auth:@a:logical.test',
    head,
  }];
  health.observe('pair', declaration, 1000);
  assertEquals(health.ready('pair', declaration[0].stream, head, 3000), true);
  assertEquals(health.ready('pair', declaration[0].stream, head, 3001), false);
  assertEquals(health.ready('pair', declaration[0].stream, head, 999), false);
  assertEquals(
    health.ready('other-pair', declaration[0].stream, head, 1000),
    false,
  );
  assertThrows(
    () =>
      health.observe('pair', [{ ...declaration[0], source: 'forged' }], 3001),
    LinkError,
  );
  assertThrows(
    () =>
      health.observe('pair', [{
        ...declaration[0],
        head: { ...head, hash: 'b'.repeat(64) },
      }], 3001),
    LinkError,
  );
  assertEquals(health.ready('pair', declaration[0].stream, head, 3001), false);
  health.observe('pair', [{
    ...declaration[0],
    stream: 'room:!r:logical.test',
  }], 3001);
  health.observe('pair', [{
    ...declaration[0],
    stream: 'auth:@other:logical.test',
  }], 3001);
  assertEquals(health.ready('pair', declaration[0].stream, head, 3001), false);
});

Deno.test('signed account auth crosses the negotiated journal and applies before its durable ACK without secrets in results', async () => {
  const f = await fixture();
  try {
    const record = await f.emit();
    const legacy = new Journal(await f.edge.server(), LINK_CAPABILITIES);
    await assertRejects(
      () => legacy.receive('home', [record]),
      LinkError,
      'unsupported record type',
    );
    await f.journal.receive('home', [record]);
    assertEquals(await f.receiver.apply(f.journal, record), true);
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), true);
    assertEquals(
      (await f.journal.heads('home', 'in', record)).applied.sequence,
      record.sequence,
    );
    const rows = await (await f.edge.server()).query(
      'SELECT result_json FROM facade_records JOIN facade_record_payloads USING(id) WHERE stream=?',
      [record.stream],
    );
    assertEquals(canonicalJson(rows).includes('$argon2'), false);
    assertEquals(canonicalJson(record).includes('privkey'), false);
    const disabled = await f.emit(false);
    await f.journal.receive('home', [disabled]);
    await f.receiver.apply(f.journal, disabled);
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
    assertEquals(
      await (await f.edge.tenant('logical.test')).query(
        'SELECT * FROM access_tokens',
      ),
      [],
    );
  } finally {
    await f.close();
  }
});

Deno.test('a forged account auth value never installs or advances its applied journal cut', async () => {
  const f = await fixture();
  try {
    const valid = await f.emit();
    const payload = structuredClone(valid.payload) as {
      signed: { signature: string; body: { phc: string | null } };
    };
    payload.signed.body.phc = null;
    const forged = await new Journal(await f.home.server(), LINK_SUPPORTED)
      .append('edge_a', {
        source: 'home',
        incarnation: f.bundle.id,
        stream: valid.stream + '-forged',
        type: 'account-auth',
        version: 1,
        operationId: 'forged-auth',
        payload,
      });
    await f.journal.receive('home', [forged]);
    await assertRejects(
      () => f.receiver.apply(f.journal, forged),
      LinkError,
      'invalid home account auth signature',
    );
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
    assertEquals(
      (await f.journal.heads('home', 'in', forged)).applied.sequence,
      0,
    );
  } finally {
    await f.close();
  }
});

Deno.test('reconciliation retries the same durable auth export after a legacy reader upgrade', async () => {
  const f = await fixture();
  try {
    const record = await f.emit();
    const source = new Journal(await f.home.server(), LINK_SUPPORTED);
    let reader = new Journal(await f.edge.server(), LINK_CAPABILITIES);
    const errors: unknown[] = [];
    const sent: unknown[] = [];
    const limits = { maxBytes: 1000000, maxItems: 100 };
    const reconciler = new JournalReconciler({
      journal: source,
      limits,
      apply: () => Promise.resolve(false),
      failed: (error) => errors.push(error),
      client: {
        peer: {
          server: 'logical.test',
          node: 'edge_a',
          incarnation: f.node.incarnation,
          pairing: f.bundle.id,
          revision: 1,
        },
        hello: async () => ({
          revision: 1,
          scopes: [],
          incoming: await reader.streams('home', 'in'),
          outgoing: [],
          exportAcks: [],
        }),
        push: async (stream, records, after) => {
          if (stream.stream === record.stream) sent.push(...records);
          await reader.receive('home', records);
          if (stream.stream === record.stream) {
            while (await f.receiver.apply(reader, stream)) { /* Drain. */ }
          }
          return await reader.acknowledgement('home', stream, after, limits);
        },
        pull: () => Promise.reject(new Error('no facade source')),
        ack: () => Promise.reject(new Error('no facade source')),
        notices: async function* () {},
      },
    });
    await reconciler.reconcile();
    await reconciler.drain();
    assertEquals(errors.length > 0, true);
    assertEquals(
      (await source.acknowledged('edge_a', record)).received.sequence,
      0,
    );
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
    reader = f.journal;
    errors.length = 0;
    await reconciler.reconcile();
    await reconciler.drain();
    assertEquals(errors, []);
    assertEquals(sent, [record, record]);
    assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), true);
    assertEquals(
      (await source.acknowledged('edge_a', record)).applied.sequence,
      record.sequence,
    );
    assertEquals(
      (await source.heads('edge_a', 'out', record)).received.sequence,
      record.sequence,
    );
  } finally {
    await f.close();
  }
});

for (const timing of ['queued', 'install', 'completion'] as const) {
  Deno.test(`obsolete auth advances only its source cut when ownership changes at ${timing}`, async () => {
    const f = await fixture();
    try {
      const old = await f.emit();
      await f.journal.receive('home', [old]);
      let receiver = f.receiver;
      if (timing === 'queued') await f.nextOwner();
      if (timing === 'install') {
        receiver = new AccountSnapshots(f.edge, f.et, f.fp, {
          ready: async () => {
            const prior = await f.owners.ready();
            await f.nextOwner();
            return prior;
          },
        });
      }
      if (timing === 'completion') {
        const db = await f.edge.tenant('logical.test');
        receiver = new AccountSnapshots(
          new Proxy(f.edge, {
            get: (store, key) => {
              if (key === 'tenant') {
                return () =>
                  Promise.resolve({
                    ...db,
                    tx: async <T>(callback: Parameters<typeof db.tx<T>>[0]) => {
                      const result = await db.tx(callback);
                      await f.nextOwner();
                      return result;
                    },
                  });
              }
              const value = Reflect.get(store, key);
              return typeof value === 'function' ? value.bind(store) : value;
            },
          }),
          f.et,
          f.fp,
          f.owners,
        );
      }
      assertEquals(await receiver.apply(f.journal, old), true);
      assertEquals(
        (await f.journal.heads('home', 'in', old)).applied.sequence,
        old.sequence,
      );
      const [scope] = await (await f.edge.server()).query(
        'SELECT source_cut,ready,pending_hash FROM facade_scopes WHERE scope=?',
        [old.stream],
      );
      const cut =
        (old.payload as { signed: { body: { sourceCut: number } } }).signed.body
          .sourceCut;
      assertEquals(scope, { source_cut: cut, ready: 0, pending_hash: null });
      if (timing !== 'completion') {
        assertEquals(
          await (await f.edge.tenant('logical.test')).query(
            'SELECT * FROM account_auth_snapshots',
          ),
          [],
        );
        assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), false);
      }
      await assertRejects(
        async () =>
          (await f.edge.tenant('logical.test')).tx((conn) =>
            requireAccountAuth(
              conn,
              'alice',
              { pairing: f.bundle.id, grantRevision: 1, ownerRevision: 2 },
              { allowstaleauth: true, authmaxstalehours: 0 },
              true,
              true,
            )
          ),
        MatrixError,
        'authentication snapshot unavailable',
      );
      const next = await f.emit();
      await f.journal.receive('home', [next]);
      assertEquals(await f.receiver.apply(f.journal, next), true);
      assertEquals(await verifyUserPassword(f.et, 'alice', 'pw'), true);
      assertEquals(
        (await f.journal.heads('home', 'in', next)).applied.sequence,
        next.sequence,
      );
      assertEquals(
        (await (await f.edge.server()).query(
          'SELECT ready FROM facade_scopes WHERE scope=?',
          [next.stream],
        ))[0].ready,
        1,
      );
    } finally {
      await f.close();
    }
  });
}

Deno.test('future auth waits for its control and a forged obsolete auth never consumes the source cut', async () => {
  const f = await fixture();
  try {
    const owner = await f.nextOwner(false);
    const future = await f.emit();
    await f.journal.receive('home', [future]);
    await assertRejects(() => f.receiver.apply(f.journal, future), LinkError);
    assertEquals(
      (await f.journal.heads('home', 'in', future)).applied.sequence,
      0,
    );
    await f.owners.apply(f.journal, owner);
    assertEquals(await f.receiver.apply(f.journal, future), true);
    const payload = structuredClone(future.payload) as {
      after: number;
      signed: { body: { ownerRevision: number } };
    };
    payload.after = payload.after + 1;
    payload.signed.body.ownerRevision = 1;
    const forged = await new Journal(await f.home.server(), LINK_SUPPORTED)
      .append('edge_a', {
        source: 'home',
        incarnation: f.bundle.id,
        stream: future.stream,
        type: 'account-auth',
        version: 1,
        operationId: 'forged-obsolete',
        payload,
      });
    await f.journal.receive('home', [forged]);
    await assertRejects(
      () => f.receiver.apply(f.journal, forged),
      LinkError,
      'invalid home account auth signature',
    );
    assertEquals(
      (await f.journal.heads('home', 'in', future)).applied.sequence,
      future.sequence,
    );
  } finally {
    await f.close();
  }
});

// Construct the signed wire body independently of the production exporter so
// receiver tests do not accidentally bless its normalization/identity choices.
async function reverseFixture() {
  const f = await fixture();
  const initial = await f.emit();
  await f.journal.receive('home', [initial]);
  await f.receiver.apply(f.journal, initial);
  const source = new Journal(await f.edge.server(), LINK_SUPPORTED);
  const destination = new Journal(await f.home.server(), LINK_SUPPORTED);
  const receiver = new AccountSnapshots(f.home, f.ht, f.hp, f.owners);
  const capture = () =>
    (f.edge.tenant('logical.test')).then((db) =>
      db.tx((conn) => captureSessionAuthority(conn, 'alice'))
    );
  const emit = async (
    change: (body: Record<string, unknown>) => void = () => {},
    signer = f.node.signer(),
  ) => {
    const cut = await capture();
    const body = {
      kind: 'session-authority',
      server: 'logical.test',
      pairing: f.bundle.id,
      grantRevision: 1,
      ownerRevision: 1,
      localpart: 'alice',
      source: f.node.node,
      incarnation: f.node.incarnation,
      authority: {
        facts: cut.facts.filter((fact) => fact.node === f.node.node),
        sessions: cut.sessions.filter((session) =>
          session.node === f.node.node
        ),
      },
    };
    change(body);
    const record = await source.append('home', {
      source: f.node.node,
      incarnation: f.node.incarnation,
      stream: 'authority:@alice:logical.test',
      type: 'account-auth',
      version: 1,
      operationId: crypto.randomUUID(),
      payload: { body, signature: await signer.sign(canonicalJson(body)) },
    });
    await destination.receive(f.node.node, [record]);
    return record;
  };
  return {
    ...f,
    source,
    destination,
    reverse: receiver,
    capture,
    reverseEmit: emit,
  };
}

Deno.test('facade authority reaches home durably before ACK and never becomes a second token issuer', async () => {
  const f = await reverseFixture();
  try {
    const session = await loginUser(f.et, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'outside',
      refresh: true,
    });
    const record = await f.reverseEmit();
    assertEquals(
      await f.reverse.applyFromFacade(f.destination, f.bundle.id, record),
      true,
    );
    await assertRejects(
      () => lookupToken(f.ht, session.accessToken),
      MatrixError,
      'operation owner unavailable',
    );
    assertEquals(
      await (await f.home.tenant('logical.test')).query(
        'SELECT * FROM access_tokens',
      ),
      [],
    );
    assertEquals(
      (await f.destination.heads(f.node.node, 'in', record)).applied.sequence,
      record.sequence,
    );
    assertEquals(canonicalJson(record).includes(session.accessToken), false);
    assertEquals(canonicalJson(record).includes(session.refreshToken!), false);
    assertEquals(canonicalJson(record).includes('$argon2'), false);
    assertEquals(
      await f.reverse.applyFromFacade(f.destination, f.bundle.id, record),
      false,
    );
  } finally {
    await f.close();
  }
});

Deno.test('Q2 unsupported same-device ingress movement preserves owner, sessions, key pools and issued inbox cuts', async () => {
  const f = await reverseFixture();
  try {
    const session = await loginUser(f.et, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'q2-outside',
      refresh: true,
    });
    const device = await deviceIdentity(f.et, 'alice', 'q2-outside');
    const db = await f.edge.tenant('logical.test');
    const publication = await publicationIdentity(
      await f.edge.server(),
      f.node.node,
    );
    await f.et.tx((tx) =>
      tx.e2ee.upload(
        device,
        validateUpload(
          {
            one_time_keys: { 'curve25519:q2': 'retained-public-key' },
            fallback_keys: { 'curve25519:q2-fallback': 'retained-fallback' },
          },
          '@alice:logical.test',
          device.deviceId,
          config().e2ee,
        ),
      )
    );
    for (const n of [1, 2]) {
      await db.tx((conn) =>
        insertMessage(conn, device, 'q2-message-' + n, {
          type: 'm.room_key',
          content: { n },
        }, config().e2ee)
      );
    }
    const issued = await f.et.tx(async (tx) => {
      const lease = await tx.slidingSync.begin(device, 'q2-encryption', null);
      const inbox = await tx.toDevice.deliverSliding(
        device,
        lease.connection,
        1,
        config().e2ee,
        String(publication.domain),
      );
      const pos = await tx.slidingSync.commit(
        device,
        lease,
        {},
        undefined,
        String(publication.domain),
      );
      return { lease, inbox, pos };
    });
    assertEquals(
      issued.inbox.events.map((event) => (event.content as { n: number }).n),
      [1],
    );
    const record = await f.reverseEmit();
    await f.reverse.applyFromFacade(f.destination, f.bundle.id, record);
    const snapshot = async () => {
      const stores = [];
      for (const store of [f.home, f.edge]) {
        const tenant = await store.tenant('logical.test');
        const tables = await tenant.query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__turso%' ORDER BY name",
        );
        const rows = [];
        for (const table of tables) {
          rows.push([
            table.name,
            await tenant.query(`SELECT * FROM "${table.name}" ORDER BY rowid`),
          ]);
        }
        stores.push(rows);
      }
      return stores;
    };
    const before = await snapshot();
    for (
      const attempt of [
        () =>
          loginUser(f.ht, {
            localpart: 'alice',
            password: 'pw',
            deviceId: 'q2-outside',
            refresh: true,
          }),
        () => lookupToken(f.ht, session.accessToken),
        () => consumeRefreshToken(f.ht, session.refreshToken!),
      ]
    ) {
      const error = await assertRejects(
        attempt,
        MatrixError,
        'operation owner unavailable',
      );
      assertEquals([error.status, error.errcode], [503, 'M_UNAVAILABLE']);
      assertEquals(
        await snapshot(),
        before,
        'an unsupported ingress move must not mutate either device authority',
      );
    }
    assertEquals(
      (await lookupToken(f.et, session.accessToken))?.user_id,
      '@alice:logical.test',
    );
    const tail = await f.et.tx(async (tx) => {
      const lease = await tx.slidingSync.begin(
        device,
        'q2-encryption',
        issued.pos,
      );
      await tx.toDevice.acknowledgeSliding(
        device,
        lease.connection,
        issued.inbox.nextBatch,
      );
      return await tx.toDevice.deliverSliding(
        device,
        lease.connection,
        1,
        config().e2ee,
        String(publication.domain),
      );
    });
    assertEquals(
      tail.events.map((event) => (event.content as { n: number }).n),
      [2],
    );
    assertEquals(
      (await db.query('SELECT key_id FROM one_time_keys')).map((row) =>
        row.key_id
      ),
      ['q2'],
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade logout barrier invalidates a concurrently issued home session at the consumer', async () => {
  const f = await reverseFixture();
  try {
    const session = await loginUser(f.ht, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'lan',
      refresh: true,
    });
    await revokeAllTokens(f.et, 'alice');
    const record = await f.reverseEmit();
    await f.reverse.applyFromFacade(f.destination, f.bundle.id, record);
    await assertRejects(
      () => lookupToken(f.ht, session.accessToken),
      MatrixError,
      'session authority revoked',
    );
    assertEquals(
      await (await f.home.tenant('logical.test')).query(
        'SELECT * FROM refresh_tokens',
      ),
      [],
    );
    const fresh = await loginUser(f.ht, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'later',
      refresh: false,
    });
    assertEquals(
      (await lookupToken(f.ht, fresh.accessToken))?.device_id,
      'later',
    );
  } finally {
    await f.close();
  }
});

for (
  const attack of [
    'signature',
    'source',
    'account',
    'home-fact',
    'home-session',
    'null-fact',
    'null-session',
    'unknown-kind',
    'grant',
    'stream',
  ] as const
) {
  Deno.test(`facade authority refuses ${attack} substitution without an applied ACK`, async () => {
    const f = await reverseFixture();
    try {
      const homeSession = await loginUser(f.ht, {
        localpart: 'alice',
        password: 'pw',
        deviceId: 'lan',
        refresh: true,
      });
      const homeCut = await (await f.home.tenant('logical.test')).tx((conn) =>
        captureSessionAuthority(conn, 'alice')
      );
      const record = await f.reverseEmit((body) => {
        if (attack === 'source') body.source = 'somewhere-else';
        if (attack === 'account') body.localpart = 'unselected';
        if (attack === 'grant') body.grantRevision = 2;
        const authority = body.authority as typeof homeCut;
        if (attack === 'null-fact') (authority.facts as unknown[]).push(null);
        if (attack === 'null-session') {
          (authority.sessions as unknown[]).push(null);
        }
        if (attack === 'unknown-kind') {
          (authority.facts as unknown[]).push({ kind: 'unknown' });
        }
        if (attack === 'home-fact') authority.facts.push(homeCut.facts[0]);
        if (attack === 'home-session') {
          authority.sessions.push(homeCut.sessions[0]);
        }
      }, attack === 'signature' ? f.ht.signer() : f.node.signer());
      let stream = record;
      if (attack === 'stream') {
        stream = await f.source.append('home', {
          ...record,
          stream: 'authority:@bob:logical.test',
          operationId: crypto.randomUUID(),
        });
        await f.destination.receive(f.node.node, [stream]);
      }
      await assertRejects(
        () => f.reverse.applyFromFacade(f.destination, f.bundle.id, stream),
        LinkError,
      );
      assertEquals(
        (await f.destination.heads(f.node.node, 'in', stream)).applied.sequence,
        0,
      );
      assertEquals(
        (await lookupToken(f.ht, homeSession.accessToken))?.device_id,
        'lan',
      );
    } finally {
      await f.close();
    }
  });
}

Deno.test('facade exporter retains only its own digest recovery and cross-ingress deletes target known home incarnations', async () => {
  const f = await reverseFixture();
  try {
    const lan = await loginUser(f.ht, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'lan',
      refresh: true,
    });
    const cut = await f.emit();
    await f.journal.receive('home', [cut]);
    await f.receiver.apply(f.journal, cut);
    await loginUser(f.et, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'outside',
      refresh: true,
    });
    await deleteDevices(f.et, 'alice', ['lan']);
    const record = await exportSessionAuthority(
      f.edge,
      f.et,
      f.fp,
      f.owners,
      f.node,
      'alice',
    );
    const again = await exportSessionAuthority(
      f.edge,
      f.et,
      f.fp,
      f.owners,
      f.node,
      'alice',
    );
    assertEquals(again, record);
    const authority = (record.payload as {
      body: { authority: Awaited<ReturnType<typeof f.capture>> };
    }).body.authority;
    assertEquals(
      authority.facts.every((fact) => fact.node === f.node.node),
      true,
    );
    assertEquals(
      authority.sessions.every((session) => session.node === f.node.node),
      true,
    );
    assertEquals(canonicalJson(record).includes('$argon2'), false);
    await f.destination.receive(f.node.node, [record]);
    await f.reverse.applyFromFacade(f.destination, f.bundle.id, record);
    await assertRejects(
      () => lookupToken(f.ht, lan.accessToken),
      MatrixError,
      'session authority revoked',
    );
    assertEquals(await f.ht.tx((tx) => tx.devices.byId('lan', 'alice')), null);
  } finally {
    await f.close();
  }
});

Deno.test('fresh account bootstrap retains retired device, issuer and barrier facts without reviving the issuer', async function testRetiredAccountBootstrap() {
  const f = await reverseFixture();
  try {
    const options = {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'retired-phone',
      refresh: true,
    };
    const old = await loginUser(f.et, options);
    await revokeAllTokens(f.et, 'alice');
    const blocked = await loginUser(f.et, options);
    const published = await exportSessionAuthority(
      f.edge,
      f.et,
      f.fp,
      f.owners,
      f.node,
      'alice',
    );
    await f.destination.receive(f.node.node, [published]);
    await f.reverse.applyFromFacade(f.destination, f.bundle.id, published);
    const publicHome = new DeviceOperations(f.home, f.ht, f.hp);
    const publicOld = new DeviceOperations(f.edge, f.et, f.fp, f.node);
    const oldRecords = await publicOld.export('alice');
    assertEquals(oldRecords.length > 0, true);
    for (const record of oldRecords) {
      await f.destination.receive(f.node.node, [record]);
      await publicHome.apply(f.destination, record, f.bundle.id);
    }
    const retired = await f.capture();
    const oldDb = await f.home.tenant('logical.test');
    const originalWire = await oldDb.query(
      'SELECT operation_id,wire_json FROM device_stream_publications WHERE localpart=? AND incarnation=? ORDER BY operation_id',
      ['alice', f.node.incarnation],
    );
    assertEquals(originalWire.length > 0, true);
    assertEquals(retired.facts.some((fact) => fact.kind === 'barrier'), true);
    assertEquals(retired.facts.some((fact) => fact.kind === 'device'), true);
    assertEquals(retired.sessions.length > 0, true);
    await f.fp.retire(await f.hp.revoke(f.bundle.id), 'a'.repeat(64));
    const edge = await f.open('replacement');
    try {
      const server = await edge.server();
      const node = await initializeNode(server, 'logical.test', 'edge_a');
      const fp = new Pairings(
        server,
        node.signer(),
        node.publicKey,
        'b'.repeat(64),
        node,
      );
      const bundle = await f.hp.create({
        node: node.node,
        url: 'https://facade.test',
        facadePin: 'b'.repeat(64),
        expires: Date.now() + 60000,
        required: [...LINK_CAPABILITIES],
      });
      await fp.accept(bundle);
      const challenge = await fp.challenge(
        bundle.id,
        bundle.secret,
        'a'.repeat(64),
      );
      await f.hp.confirm(
        bundle.id,
        await fp.complete(
          bundle.id,
          await f.hp.grant(bundle.id, challenge),
          'a'.repeat(64),
        ),
      );
      const tenant = await enrolledTenant(edge, fp, 'logical.test', node.node);
      const db = await edge.tenant('logical.test');
      const journal = new Journal(server, LINK_SUPPORTED);
      const owners = new OwnerControls(server, db, fp, node);
      const control = await exportOwnerControl(f.home, f.ht, f.hp, bundle.id);
      await journal.receive('home', [control]);
      await owners.apply(journal, control);
      const record = await exportAccountAuth(
        f.home,
        f.ht,
        f.hp,
        bundle.id,
        'alice',
        true,
      );
      await journal.receive('home', [record]);
      const receiver = new AccountSnapshots(edge, tenant, fp, owners);
      try {
        assertEquals(await receiver.apply(journal, record), true);
      } catch (cause) {
        throw new Error(
          'fresh bootstrap must apply complete historical account facts',
          { cause },
        );
      }
      const captured = await db.tx((conn) =>
        captureSessionAuthority(conn, 'alice')
      );
      assertEquals(
        captured.facts.filter((fact) =>
          fact.incarnation === f.node.incarnation
        ),
        retired.facts,
      );
      assertEquals(
        captured.sessions.filter((session) =>
          session.incarnation === f.node.incarnation
        ),
        retired.sessions,
      );
      const publicFresh = new DeviceOperations(edge, tenant, fp, node);
      for (const record of await publicHome.bootstrap('alice', bundle.id)) {
        await journal.receive('home', [record]);
        await publicFresh.apply(journal, record);
      }
      const retiredWire = await db.query(
        'SELECT operation_id,wire_json FROM device_stream_publications WHERE localpart=? AND incarnation=? ORDER BY operation_id',
        ['alice', f.node.incarnation],
      );
      assertEquals(
        retiredWire,
        originalWire,
        'key history must keep the original retired wire identities',
      );
      await assertRejects(
        () => lookupToken(tenant, old.accessToken),
        MatrixError,
        'session authority revoked',
      );
      await assertRejects(
        () => lookupToken(tenant, blocked.accessToken),
        MatrixError,
        'operation owner unavailable',
      );
      await assertRejects(
        () => loginUser(tenant, options),
        MatrixError,
        'operation owner unavailable',
      );
      const fresh = await loginUser(tenant, {
        ...options,
        deviceId: 'new-phone',
      });
      assertEquals(
        (await lookupToken(tenant, fresh.accessToken))?.device_id,
        'new-phone',
      );
    } finally {
      await edge.close();
    }
  } finally {
    await f.close();
  }
});

Deno.test('exact tenant receipt: reverse authority finishes after revocation and cold reopen', async () => {
  const f = await reverseFixture();
  let cold: Awaited<ReturnType<typeof f.open>> | undefined;
  try {
    const token = await loginUser(f.ht, {
      localpart: 'alice',
      password: 'pw',
      deviceId: 'lan',
      refresh: true,
    });
    await revokeAllTokens(f.et, 'alice');
    const record = await f.reverseEmit();
    const interrupted = new Proxy(f.destination, {
      get(journal, key) {
        if (key === 'apply' || key === 'finishTenantStage') {
          return () => Promise.reject(new Error('after tenant commit'));
        }
        const value = Reflect.get(journal, key);
        return typeof value === 'function' ? value.bind(journal) : value;
      },
    });
    await assertRejects(
      () => f.reverse.applyFromFacade(interrupted, f.bundle.id, record),
      Error,
      'after tenant commit',
    );
    assertEquals(
      (await f.destination.heads(f.node.node, 'in', record)).applied.sequence,
      0,
    );
    await f.hp.revoke(f.bundle.id);
    await f.home.close();
    cold = await f.open('home');
    const tenant = await openTenant(cold, 'logical.test');
    const pairings = new Pairings(
      await cold.server(),
      tenant.signer(),
      tenant.publicB64,
      'a'.repeat(64),
    );
    const journal = new Journal(await cold.server(), LINK_SUPPORTED);
    const receiver = new AccountSnapshots(cold, tenant, pairings, f.owners);
    await assertRejects(
      () => lookupToken(tenant, token.accessToken),
      MatrixError,
      'session authority revoked',
    );
    try {
      assertEquals(
        await receiver.applyFromFacade(journal, f.bundle.id, record),
        true,
      );
    } catch (cause) {
      throw new Error('the exact tenant receipt must finish', { cause });
    }
    assertEquals(
      (await journal.heads(f.node.node, 'in', record)).applied.sequence,
      record.sequence,
    );
    const facts = await (await cold.tenant('logical.test')).query(
      "SELECT id FROM authority_facts WHERE kind='barrier'",
    );
    assertEquals(facts.length, 1);
  } finally {
    await cold?.close();
    await f.close();
  }
});

Deno.test('exact tenant receipt: committed account prefix settles without live ownership', async () => {
  const f = await fixture();
  let cold: Awaited<ReturnType<typeof f.open>> | undefined;
  function readBarriers(db: Awaited<ReturnType<typeof f.edge.tenant>>) {
    return db.query(
      "SELECT id FROM authority_facts WHERE localpart='alice' AND kind='barrier' ORDER BY id",
    );
  }
  try {
    const first = await f.emit();
    const tenant = await f.edge.tenant('logical.test');
    assertEquals(await readBarriers(tenant), []);
    await revokeAllTokens(f.ht, 'alice');
    const last = await f.emit();
    const expectedBarriers = await readBarriers(
      await f.home.tenant('logical.test'),
    );
    assertEquals(expectedBarriers.length, 1);
    assertEquals(last.sequence, first.sequence + 1);
    await f.journal.receive('home', [first, last]);
    const interrupted = new Proxy(f.journal, {
      get(journal, key) {
        if (key === 'applyStaged') {
          return () => Promise.reject(new Error('account prefix ACK lost'));
        }
        const value = Reflect.get(journal, key);
        return typeof value === 'function' ? value.bind(journal) : value;
      },
    });
    await assertRejects(
      () => f.receiver.apply(interrupted, first),
      Error,
      'account prefix ACK lost',
    );
    assertEquals(await readBarriers(tenant), expectedBarriers);
    const db = await f.edge.server();
    const args = [f.bundle.id, first.stream];
    const scope = ' FROM facade_scopes WHERE incarnation=? AND scope=?';
    assertEquals(
      await db.query('SELECT pending_hash,pending_stage' + scope, args),
      [
        { pending_hash: last.hash, pending_stage: null },
      ],
    );
    assertEquals(
      (await f.journal.heads('home', 'in', first)).applied.sequence,
      0,
    );
    const revocation = await f.hp.revoke(f.bundle.id);
    await f.fp.retire(revocation, 'a'.repeat(64));
    await f.edge.close();
    cold = await f.open('edge');
    const server = await cold.server();
    const journal = new Journal(server, LINK_SUPPORTED);
    const pairings = new Pairings(
      server,
      f.node.signer(),
      f.node.publicKey,
      'b'.repeat(64),
      f.node,
    );
    const receiver = new AccountSnapshots(
      cold,
      await openTenant(cold, 'logical.test'),
      pairings,
    );
    try {
      assertEquals(await receiver.apply(journal, first), true);
    } catch (cause) {
      throw new Error('the exact tenant receipt must finish', { cause });
    }
    assertEquals(
      await readBarriers(await cold.tenant('logical.test')),
      expectedBarriers,
    );
    assertEquals(
      (await journal.heads('home', 'in', first)).applied.hash,
      last.hash,
    );
    assertEquals(
      await server.query('SELECT ready,pending_hash' + scope, args),
      [
        { ready: 0, pending_hash: null },
      ],
    );
    assertEquals(await receiver.apply(journal, first), false);
  } finally {
    await cold?.close();
    await f.close();
  }
});

Deno.test('account export drains independent users fairly and shutdown waits for admitted work', async () => {
  const f = await fixture();
  const hold = Promise.withResolvers<void>(),
    other = Promise.withResolvers<void>();
  const emitted: string[] = [];
  const errors: unknown[] = [];
  const worker = startAccountExports({
    store: f.home,
    tenant: f.ht,
    pollseconds: 60,
    users: () => Promise.resolve(['alice', 'bob']),
    emit: async (user) => {
      emitted.push(user);
      if (user === 'alice') await hold.promise;
      else other.resolve();
      return [];
    },
    changed: () => {},
    failed: (error) => errors.push(error),
  });
  try {
    await bounded(other.promise);
    assertEquals(emitted, ['alice', 'bob']);
    let closed = false;
    const closing = worker.close().then(() => closed = true);
    await Promise.resolve();
    assertEquals(closed, false);
    hold.resolve();
    await bounded(closing);
    assertEquals(errors, []);
  } finally {
    hold.resolve();
    await worker.close();
    await f.close();
  }
});

Deno.test('account export does not signal when a scan emits no records', async function testEmptyAccountExport() {
  const f = await fixture();
  const emitted = Promise.withResolvers<void>();
  const events: string[] = [];
  const worker = startAccountExports({
    store: f.home,
    tenant: f.ht,
    pollseconds: 60,
    users: () => Promise.resolve(['alice']),
    emit: function emitNothing() {
      events.push('emit');
      emitted.resolve();
      return Promise.resolve([]);
    },
    changed: function recordWake() {
      events.push('wake');
    },
    failed: function recordFailure() {
      events.push('failure');
    },
  });
  try {
    await bounded(emitted.promise);
    await worker.close();
    assertEquals(events, ['emit']);
  } finally {
    await worker.close();
    await f.close();
  }
});

Deno.test('link export wakes only the deduplicated streams that appended records', async function testFreshExportWake() {
  const f = await fixture();
  const wakes: (readonly Stream[])[] = [];
  function countWake(streams: readonly Stream[]) {
    wakes.push(streams);
  }
  try {
    const journal = new Journal(await f.home.server(), LINK_SUPPORTED);
    const source = { source: 'home', incarnation: f.bundle.id };
    const input = {
      ...source,
      stream: 'control',
      type: 'control',
      version: 1,
      operationId: 'one',
      payload: null,
    };
    const first = await journal.append('edge', input);
    const replay = await journal.append('edge', input);
    assertEquals(replay, first);
    const second = await journal.append('edge', {
      ...input,
      operationId: 'two',
    });
    const other = await journal.append('edge', {
      ...input,
      stream: 'other',
      operationId: 'three',
    });
    notifyExportChange(null, countWake);
    notifyExportChange([], countWake);
    notifyExportChange(replay, countWake);
    assertEquals(wakes, []);
    notifyExportChange([first, replay, second, other], countWake);
    assertEquals(wakes, [[
      { ...source, stream: 'control' },
      { ...source, stream: 'other' },
    ]]);
  } finally {
    await f.close();
  }
});
