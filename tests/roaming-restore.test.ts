import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { createBackup } from '#engine/backup/bundle.ts';
import { prepareFacadeLogRestore } from '#engine/backup/facade-archive.ts';
import { bindReplacementArchive } from '#engine/backup/home-archive.ts';
import { assertRestoreReport } from '#engine/backup/report.ts';
import { restoreBackup } from '#engine/backup/restore.ts';
import { publishClientSync } from '#engine/client/sync-publication.ts';
import { loadedConfig } from '#engine/config.ts';
import {
  AccountSnapshots,
  exportAccountAuth,
} from '#engine/facade/accounts.ts';
import {
  AuthLinkHealth,
  FacadeAuth,
  homeSessionIngress,
} from '#engine/facade/auth.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import { exportOwnerControl, OwnerControls } from '#engine/facade/ownership.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import {
  type Cut,
  EMPTY_CUT,
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
  RESTORE_SEAL_CAPABILITY,
  roamingStream,
  type Stream,
} from '#engine/facade/protocol.ts';
import {
  localRestoreReplacement,
  restoredReplayEntries,
  sealedArchiveDenial,
} from '#engine/facade/restore-log.ts';
import { startRestoreReplay } from '#engine/facade/restore-replay.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import { bindRole } from '#engine/facade/role.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { restoreArchiveRoot } from '#engine/store/restore-archive.ts';
import { hashToken, revokeToken } from '#engine/tenant/auth.ts';
import { openTenant } from '#engine/tenant/index.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { hashPassword, loginUser } from '#engine/tenant/users.ts';
import { fixture } from './support/facade-device-link-fixture.ts';
import {
  bindDisconnectedRoaming,
  listen,
  password,
} from './support/roaming-http.ts';
import { limits, nodeId, server } from './support/roaming-pair.ts';

const alice = '@alice:' + server;
const scope = { selected: new Set(['alice']) };
type Listener = Awaited<ReturnType<typeof listen>>;

async function unlockFixtureArchives(dir: string) {
  for (const side of ['home', 'replacement', 'roundtrip']) {
    try {
      await Deno.chmod(restoreArchiveRoot(join(dir, side)), 0o700);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

async function retiredLogout(
  reply: ReturnType<Listener['call']>,
  label: string,
) {
  const { status, body } = await reply;
  assertEquals(
    { status, errcode: body.errcode, softLogout: body.soft_logout },
    {
      status: 401,
      errcode: 'M_UNKNOWN_TOKEN',
      softLogout: undefined,
    },
    label,
  );
  assert(!Object.hasOwn(body, 'soft_logout'), label);
}

async function exactCut(
  journal: Journal,
  peer: string,
  stream: Stream,
  after = 0,
) {
  const { records } = await journal.page(peer, 'out', stream, after, limits);
  assertEquals(records.length, 1);
  return records[0];
}

Deno.test(
  'roaming restore: real replacement seal fences old access and preserves fresh bootstrap',
  async function sealedRoamingRestore(t) {
    const f = await fixture();
    const cfg = loadedConfig();
    const homePin = 'a'.repeat(64), edgePin = 'b'.repeat(64);
    const backup = join(f.dir, 'backup');
    function settings(role: 'home' | 'facade', id: string) {
      return {
        ...cfg,
        configPath: null,
        config: {
          ...cfg.config,
          server: { ...cfg.config.server, name: server, role },
          facade: { ...cfg.config.facade, nodeid: nodeId },
          store: { ...cfg.config.store, dir: join(f.dir, id) },
          media: { ...cfg.config.media, root: join(f.dir, id + '-media') },
          federation: { ...cfg.config.federation, enabled: false },
        },
      };
    }
    const listeners: Listener[] = [];
    const stores: Awaited<ReturnType<typeof f.open>>[] = [];
    const health = new AuthLinkHealth({ notify: 'sse', pollseconds: 30 });
    const connected = new AbortController();
    let replay: ReturnType<typeof startRestoreReplay> | undefined;
    try {
      await f.ht.tx((tx) =>
        tx.credentials.set('alice', hashPassword(password))
      );
      const oldAuth = await exportAccountAuth(
        f.home,
        f.ht,
        f.hp,
        f.bundle.id,
        'alice',
        true,
      );
      await f.ej.receive('home', [oldAuth]);
      assert(
        await new AccountSnapshots(f.edge, f.et, f.fp, f.owners).apply(
          f.ej,
          oldAuth,
        ),
      );
      const retired = await loginUser(f.et, {
        localpart: 'alice',
        deviceId: 'EDGE',
        password,
        refresh: true,
      });
      assert(retired.refreshToken);
      const oldRefresh = retired.refreshToken;
      const issued = await loginUser(f.ht, {
        localpart: 'alice',
        deviceId: 'HOME-APPLIED',
        password,
        refresh: false,
      });
      const pairing = f.bundle.id;
      const selection = { ...scope, pairing };
      const home = new RoamingCuts(f.home, f.ht, f.hp, undefined, selection);
      const oldEdge = new RoamingCuts(f.edge, f.et, f.fp, f.node, selection);
      const stream = roamingStream(
        alice,
        (await f.fp.active()).body.revision,
        2,
      );
      const forward = { source: 'home', incarnation: pairing, stream };
      const reverse = {
        source: nodeId,
        incarnation: f.node.incarnation,
        stream,
      };
      await home.pin(pairing, 'alice');
      await oldEdge.pin(pairing, 'alice');
      await oldEdge.publish(pairing);
      const oldCut = await exactCut(f.ej, 'home', reverse);
      await f.hj.receive(nodeId, [oldCut]);
      assert(await home.apply(f.hj, reverse, pairing));
      await home.publish(pairing);
      const bootstrap = await exactCut(f.hj, nodeId, forward);
      await f.ej.receive('home', [bootstrap]);
      assert(await oldEdge.apply(f.ej, forward, pairing));

      const homeServer = await f.home.server();
      const homeTenant = await openTenant(f.home, server, {
        ingress: homeSessionIngress(homeServer, server),
      });
      const oldEdgeTenant = await openTenant(f.edge, server);
      bindDisconnectedRoaming(homeTenant, f.hj, home);
      bindDisconnectedRoaming(oldEdgeTenant, f.ej, oldEdge);
      const homeHttp = await listen({
        store: f.home,
        server: homeServer,
        tenant: homeTenant,
      });
      listeners.push(homeHttp);
      const oldHttp = await listen({
        store: f.edge,
        server: await f.edge.server(),
        tenant: oldEdgeTenant,
      });
      listeners.push(oldHttp);
      for (const ingress of [oldHttp, homeHttp]) {
        assertEquals(
          (await ingress.call('account/whoami', retired.accessToken)).status,
          200,
        );
      }
      assertEquals(
        (await oldHttp.call('account/whoami', issued.accessToken)).status,
        200,
      );
      // Authentication records first use. Apply that suffix before setting up
      // the deliberately received-but-unapplied cut below.
      await home.publish(pairing);
      const applied = await exactCut(f.hj, nodeId, forward, bootstrap.sequence);
      await f.ej.receive('home', [applied]);
      assert(await oldEdge.apply(f.ej, forward, pairing));
      const edgeOnly = await loginUser(f.et, {
        localpart: 'alice',
        deviceId: 'EDGE-ARCHIVE-ONLY',
        password,
        refresh: false,
      });
      const edgeOnlyHash = await hashToken(edgeOnly.accessToken);

      const unapplied = await loginUser(f.ht, {
        localpart: 'alice',
        deviceId: 'HOME-RECEIVED',
        password,
        refresh: false,
      });
      await home.pin(pairing, 'alice');
      await home.publish(pairing);
      const pendingCut = await exactCut(
        f.hj,
        nodeId,
        forward,
        applied.sequence,
      );
      const offered = pendingCut.payload as {
        body: { state: { sessions: { digest: string }[] } };
      };
      const pendingDigest = await hashToken(unapplied.accessToken);
      assert(
        offered.body.state.sessions.some(({ digest }) =>
          digest === pendingDigest
        ),
      );
      await f.ej.receive('home', [pendingCut]);
      const cutOf = ({ sequence, hash }: Cut) => ({ sequence, hash });
      assertEquals(await f.ej.heads('home', 'in', forward), {
        ...forward,
        received: cutOf(pendingCut),
        applied: cutOf(applied),
      });
      assertEquals(
        (await oldHttp.call('account/whoami', unapplied.accessToken)).status,
        401,
      );
      const source = settings('facade', 'edge');
      await Deno.mkdir(source.config.media.root);
      await createBackup(f.edge, backup, source);

      const target = settings('facade', 'replacement');
      const prepared = await prepareFacadeLogRestore(backup, target);
      const edge = await f.open('replacement');
      stores.push(edge);
      await bindRole(edge, { role: 'facade', server, node: nodeId });
      const edgeDb = await edge.server();
      const node = await initializeNode(edgeDb, server, nodeId);
      const fp = new Pairings(
        edgeDb,
        node.signer(),
        node.publicKey,
        edgePin,
        node,
      );
      await f.hp.revokeForRestore(pairing);
      const replacement = await f.hp.create({
        node: nodeId,
        url: 'https://replacement.test',
        facadePin: edgePin,
        expires: Date.now() + 60_000,
        required: [...LINK_CAPABILITIES, RESTORE_SEAL_CAPABILITY],
      });
      const archive = await bindReplacementArchive(
        backup,
        settings('home', 'home'),
        f.home,
        f.hp,
        pairing,
        replacement.id,
      );
      await fp.accept(replacement);
      const grant = await f.hp.grant(
        replacement.id,
        await fp.challenge(replacement.id, replacement.secret, homePin),
      );
      assertEquals(await localRestoreReplacement(edgeDb), undefined);
      assertEquals(
        await sealedArchiveDenial(edgeDb, replacement.id, edgeOnlyHash, false),
        false,
      );
      const completed = await fp.complete(replacement.id, grant, homePin);
      assert(completed.body.seal);
      assertEquals(await localRestoreReplacement(edgeDb), replacement.id);
      assertEquals(
        (await homeHttp.call('account/whoami', issued.accessToken)).status,
        200,
        'link revocation must leave ordinary home sessions available',
      );
      assertEquals(
        (await homeHttp.call('account/whoami', retired.accessToken)).status,
        200,
        'the facade seal alone has not yet retired the key at home',
      );
      // Capture the authenticated identity before home learns about the seal.
      const inFlight = {
        localpart: 'alice',
        device: await deviceIdentity(homeTenant, 'alice', 'EDGE'),
        session: await hashToken(retired.accessToken),
      };
      await f.hp.confirm(replacement.id, completed);
      await t.step(
        'in-flight sync publication honors the predecessor hard logout',
        async () => {
          const error = await assertRejects(
            () =>
              publishClientSync(
                { tenant: homeTenant },
                inFlight,
                undefined,
                function unexpectedPublication() {
                  return Promise.reject(
                    new Error('retired sync reached publication'),
                  );
                },
              ),
            MatrixError,
          );
          const body = error.responseBody();
          assertEquals(
            [error.status, error.errcode, body.soft_logout],
            [401, 'M_UNKNOWN_TOKEN', undefined],
          );
          assert(!Object.hasOwn(body, 'soft_logout'));
        },
      );
      await assertRestoreReport(edge);
      assertEquals(archive.digest, prepared.report.facadeLog?.archiveDigest);
      const oldBinding = prepared.report.facadeLog!.oldBinding;
      const homeDb = await f.home.server();
      assertEquals(
        (await homeDb.tx((conn) =>
          f.hp.retiredReplayKey(
            conn,
            pairing,
            oldBinding,
            replacement.id,
          )
        )).retirementKind,
        'seal',
      );

      const tenant = await enrolledTenant(edge, fp, server, nodeId);
      const journal = new Journal(edgeDb, LINK_SUPPORTED);
      const owners = new OwnerControls(
        edgeDb,
        await edge.tenant(server),
        fp,
        node,
      );
      const control = await exportOwnerControl(
        f.home,
        f.ht,
        f.hp,
        replacement.id,
      );
      await journal.receive('home', [control]);
      assert(await owners.apply(journal, control));
      const auth = await exportAccountAuth(
        f.home,
        f.ht,
        f.hp,
        replacement.id,
        'alice',
        true,
      );
      await journal.receive('home', [auth]);
      assert(
        await new AccountSnapshots(edge, tenant, fp, owners).apply(
          journal,
          auth,
        ),
      );
      health.connected(replacement.id, connected.signal);
      const facadeAuth = new FacadeAuth(edgeDb, fp, node, health, {
        replicatecredentials: true,
        allowstaleauth: true,
        authmaxstalehours: 1,
      });
      const edgeTenant = await openTenant(edge, server, {
        ingress: facadeAuth,
      });
      const receiver = new RoamingCuts(edge, tenant, fp, node, {
        ...scope,
        pairing: replacement.id,
      });
      bindDisconnectedRoaming(edgeTenant, journal, receiver);
      const edgeHttp = await listen({
        store: edge,
        server: edgeDb,
        tenant: edgeTenant,
      });
      listeners.push(edgeHttp);

      await t.step(
        'retired access hard-logs out at home and on the replacement',
        async function retiredIssuerReads() {
          for (
            const [side, ingress] of [['home', homeHttp], [
              'replacement',
              edgeHttp,
            ]] as const
          ) {
            for (
              const route of [
                'account/whoami',
                'sync?timeout=0',
                `user/${encodeURIComponent(alice)}/account_data/m.direct`,
              ]
            ) {
              await retiredLogout(
                ingress.call(route, retired.accessToken),
                `${side} ${route}`,
              );
            }
          }
          const members = 'rooms/!archived:test/members';
          await retiredLogout(
            edgeHttp.call(members, retired.accessToken),
            `replacement ${members}`,
          );
          await retiredLogout(
            edgeHttp.call('keys/query', retired.accessToken, {
              device_keys: { [alice]: [] },
            }),
            'sealed replacement key query',
          );
        },
      );
      await t.step('retired issuer refresh hard-logs out', () =>
        retiredLogout(
          edgeHttp.call('refresh', undefined, { refresh_token: oldRefresh }),
          'replacement refresh',
        ));
      await t.step(
        'retired facade refresh stays unknown at home',
        () =>
          retiredLogout(
            homeHttp.call('refresh', undefined, { refresh_token: oldRefresh }),
            'home refresh',
          ),
      );
      await t.step(
        'archive-only access is denied, but unknown refresh is not a soft logout',
        async () => {
          await retiredLogout(
            edgeHttp.call('account/whoami', edgeOnly.accessToken),
            'archive-only access',
          );
          const unknown = await edgeHttp.call('refresh', undefined, {
            refresh_token: crypto.randomUUID(),
          });
          assertEquals({
            status: unknown.status,
            errcode: unknown.body.errcode,
            softLogout: unknown.body.soft_logout,
          }, {
            status: 401,
            errcode: 'M_UNKNOWN_TOKEN',
            softLogout: undefined,
          });
        },
      );
      await t.step('repeated cut cannot restore retired access', async () => {
        const heads = await f.hj.heads(nodeId, 'in', reverse);
        await f.hj.receive(nodeId, [oldCut]);
        assertEquals(await f.hj.heads(nodeId, 'in', reverse), heads);
        assertEquals(await home.apply(f.hj, reverse, pairing), false);
        await assertRejects(
          () => home.verify(pairing, [oldCut]),
          LinkError,
          'inactive roaming grant',
        );
        await retiredLogout(
          homeHttp.call('account/whoami', retired.accessToken),
          'after repeated cut',
        );
      });

      const blocked: unknown[] = [];
      replay = startRestoreReplay(edgeDb, {
        store: target.config.store,
        directory: edge.directory,
        requireScope: () => Promise.resolve(),
        changed() {},
        blocked(_entry, error) {
          blocked.push(error);
        },
      });
      await replay.hello(await fp.captureReplicaBinding(), true);
      await replay.changed();
      await t.step(
        'sealed replay does not install archived roaming cuts or credentials',
        async () => {
          assertEquals(blocked, []);
          const { sanitation } = prepared.report;
          assert(
            sanitation && typeof sanitation === 'object' &&
              'archivedCredentialsNotInstalled' in sanitation,
          );
          assertEquals(sanitation.archivedCredentialsNotInstalled, true);
          assertEquals(await journal.heads('home', 'in', forward), {
            ...forward,
            received: EMPTY_CUT,
            applied: EMPTY_CUT,
          });
          assert(
            !(await restoredReplayEntries(edgeDb)).some(({ resource }) =>
              resource === stream
            ),
          );
          assertEquals(
            await (await edge.tenant(server)).query(
              'SELECT 1 FROM roaming_access_tokens WHERE digest IN (?,?,?)',
              [
                await hashToken(retired.accessToken),
                await hashToken(issued.accessToken),
                pendingDigest,
              ],
            ),
            [],
          );
          await retiredLogout(
            edgeHttp.call('account/whoami', retired.accessToken),
            'replacement issuer after sealed replay',
          );
          // The home owner is still live. Its session can be known but not
          // authenticated here without a cut scoped to this replacement.
          assertEquals(
            (await edgeHttp.call('account/whoami', issued.accessToken)).status,
            503,
          );
          assertEquals(
            (await edgeHttp.call('account/whoami', unapplied.accessToken))
              .status,
            503,
          );
        },
      );

      await t.step(
        'portable report counts only materialized holds from the same sealed archive',
        async () => {
          const portable = await restoreBackup(
            backup,
            {},
            settings('facade', 'portable'),
          );
          const retained = await f.open('portable');
          stores.push(retained);
          await assertRestoreReport(retained);
          const report = JSON.parse(
            await Deno.readTextFile(portable.reportPath),
          );
          assertEquals(report.sanitation.tenants[0].roamingAccess, {
            disposition: 'withheld',
            heldDigests: 2,
          });
          const db = await retained.tenant(server);
          const rows = await db.query(
            "SELECT DISTINCT digest FROM roaming_access_marks WHERE kind='restore' ORDER BY digest",
          );
          assertEquals(
            rows.map(({ digest }) => digest),
            (await Promise.all([
              hashToken(retired.accessToken),
              hashToken(issued.accessToken),
            ])).sort(),
          );
          const retainedJournal = new Journal(
            await retained.server(),
            LINK_SUPPORTED,
          );
          assertEquals(await retainedJournal.heads('home', 'in', forward), {
            ...forward,
            received: cutOf(pendingCut),
            applied: cutOf(applied),
          });
        },
      );

      await t.step(
        'surviving home can authenticate a fresh session with a new signed bootstrap',
        async () => {
          // Do not let this positive control republish either archived home token.
          await revokeToken(f.ht, issued.accessToken);
          await revokeToken(f.ht, unapplied.accessToken);
          const login = await homeHttp.call('login', undefined, {
            type: 'm.login.password',
            identifier: { type: 'm.id.user', user: 'alice' },
            password,
            device_id: 'FRESH',
            refresh_token: true,
          });
          assertEquals(login.status, 200);
          const access = login.body.access_token;
          assert(typeof access === 'string');
          assertEquals(
            (await homeHttp.call('account/whoami', access)).status,
            200,
          );
          assertEquals(
            (await edgeHttp.call('account/whoami', access)).status,
            401,
          );
          const selected = { ...scope, pairing: replacement.id };
          const sender = new RoamingCuts(
            f.home,
            f.ht,
            f.hp,
            undefined,
            selected,
          );
          const binding = {
            source: 'home',
            incarnation: replacement.id,
            stream: roamingStream(alice, grant.body.revision, 2),
          };
          await sender.pin(replacement.id, 'alice');
          await sender.publish(replacement.id);
          const fresh = await exactCut(f.hj, nodeId, binding);
          assertEquals(fresh.sequence, 1);
          await journal.receive('home', [fresh]);
          assert(await receiver.apply(journal, binding, replacement.id));
          const reply = await edgeHttp.call('account/whoami', access);
          assertEquals({
            status: reply.status,
            user: reply.body.user_id,
            device: reply.body.device_id,
          }, { status: 200, user: alice, device: 'FRESH' });
        },
      );

      await t.step(
        'sealed denial persists through backup and restore without installing authority',
        async () => {
          const sealedBackup = join(f.dir, 'sealed-backup');
          await createBackup(edge, sealedBackup, target);
          await restoreBackup(
            sealedBackup,
            {},
            settings('facade', 'roundtrip'),
          );
          const restored = await f.open('roundtrip');
          stores.push(restored);
          await assertRestoreReport(restored);
          const db = await restored.server();
          const restoredNode = await initializeNode(db, server, nodeId);
          const pairings = new Pairings(
            db,
            restoredNode.signer(),
            restoredNode.publicKey,
            edgePin,
            restoredNode,
          );
          const ingress = new FacadeAuth(db, pairings, restoredNode, health, {
            replicatecredentials: true,
            allowstaleauth: true,
            authmaxstalehours: 1,
          });
          const listener = await listen({
            store: restored,
            server: db,
            tenant: await openTenant(restored, server, { ingress }),
          });
          listeners.push(listener);
          await retiredLogout(
            listener.call('account/whoami', edgeOnly.accessToken),
            'restored archive-only access',
          );
          await retiredLogout(
            listener.call('refresh', undefined, { refresh_token: oldRefresh }),
            'restored predecessor refresh',
          );
          const tenantDb = await restored.tenant(server);
          const refreshHash = await hashToken(oldRefresh);
          assertEquals(
            await tenantDb.query(
              'SELECT 1 FROM session_authority WHERE hash IN (?,?)',
              [edgeOnlyHash, refreshHash],
            ),
            [],
          );
          assertEquals(
            await tenantDb.query('SELECT 1 FROM access_tokens WHERE token=?', [
              edgeOnlyHash,
            ]),
            [],
          );
          assertEquals(
            await tenantDb.query('SELECT 1 FROM refresh_tokens WHERE token=?', [
              refreshHash,
            ]),
            [],
          );
        },
      );
      await t.step(
        'replacement password login issues a usable session with a new device',
        async function freshReplacementLogin() {
          const login = await edgeHttp.call('login', undefined, {
            type: 'm.login.password',
            identifier: { type: 'm.id.user', user: 'alice' },
            password,
          });
          assertEquals(login.status, 200);
          const { access_token: access, device_id: device } = login.body;
          assert(typeof access === 'string');
          assert(typeof device === 'string' && device.length > 0);
          assert(device !== 'EDGE');
          const whoami = await edgeHttp.call('account/whoami', access);
          assertEquals(
            [whoami.status, whoami.body.user_id, whoami.body.device_id],
            [200, alice, device],
          );
        },
      );
    } finally {
      connected.abort();
      await replay?.close();
      for (const listener of listeners) await listener.close();
      for (const store of stores.reverse()) await store.close();
      await unlockFixtureArchives(f.dir);
      await f.close();
    }
  },
);
