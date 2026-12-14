import { assert, assertEquals, assertMatch, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';
import { facadeProcess } from '#tests/helpers/facade-process.ts';
import { bounded, pause } from '#tests/helpers/server-process.ts';
import { facadeTls } from '#tests/support/facade-tls.ts';
import { adminCall } from '#tests/admin-client.ts';
import { loadConfig } from '#engine/config.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import {
  LINK_CAPABILITIES,
  RESTORE_SEAL_CAPABILITY,
} from '#engine/facade/protocol.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { restoreArchiveRoot } from '#engine/store/restore-archive.ts';
import { openTenant } from '#engine/tenant/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { AdminError } from '#root/api/admin/protocol.ts';
import { requireFacadeBackupReady } from '#root/api/facade.ts';

const schemas = {
  server: serverSchema,
  tenant: tenantSchema,
  room: roomSchema,
};
const server = 'restore-cli.test';
const node = 'edge';
const url = 'https://127.0.0.1:1';

function operatorCommand(config: string, name: string, args: string[]) {
  return new DiagnosticCommand(name, {
    args,
    env: { COMMUNICO_CONFIG: config, DENO_NO_PROMPT: '1' },
    stdout: 'piped',
    stderr: 'piped',
  });
}

Deno.test('facade restore CLI: fence confirmation precedes archive verification and store creation', async function rejectUnsafeRestore() {
  const root = await Deno.makeTempDir({ prefix: 'restore-cli-' });
  const config = join(root, 'facade.toml');
  const store = join(root, 'store');
  const media = join(root, 'media');
  const bundle = join(root, 'broken');
  try {
    await Deno.writeTextFile(
      config,
      `[server]\nname="restore-cli.test"\nrole="facade"\n` +
        `[store]\ndir=${JSON.stringify(store)}\n` +
        `[media]\nroot=${JSON.stringify(media)}\n` +
        '[facade]\nphase="f2"\n',
    );
    await Deno.mkdir(bundle);
    const command = (confirmation: string[]) =>
      operatorCommand(config, 'sh', [
        'communico',
        'facade',
        'restore',
        bundle,
        ...confirmation,
      ]).output();
    const missing = await command([]);
    assertEquals(missing.code, 2);
    assertMatch(new TextDecoder().decode(missing.stderr), /--fenced/);
    const corrupt = await command(['--fenced']);
    assertEquals(corrupt.code, 1);
    assertMatch(new TextDecoder().decode(corrupt.stderr), /manifest\.json/);
    await assertRejects(() => Deno.stat(store), Deno.errors.NotFound);
    await assertRejects(() => Deno.stat(media), Deno.errors.NotFound);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function recoveryConfig(
  dir: string,
  root: string,
  role: 'home' | 'facade',
  linkUrl = url,
  pairfile?: string,
) {
  const defaultsPath = 'defaults/communico.toml';
  const configPath = join(dir, root + '.toml');
  const socket = join(dir, root + '.sock');
  await Deno.writeTextFile(
    configPath,
    `[server]\nname="${server}"\nrole="${role}"\nport=0\n` +
      `[store]\ndir="${join(dir, root)}"\n` +
      `[media]\nroot="${join(dir, root + '-media')}"\n` +
      `[admin]\nsocket="${socket}"\n` +
      `[wellknown]\nclient="https://${server}"\n` +
      '[federation]\nenabled=false\n' +
      `[facade]\nphase="f2"\nnodeid="${node}"\nurl="${linkUrl}"\nlinkport=0\npollseconds=1\n` +
      `linkcert="${dir}/${role}.crt"\nlinkkey="${dir}/${role}.key"\nlinkcacerts=["${dir}/ca.crt"]\n` +
      (role === 'home' ? `nodes=["${node}"]\n` : '') +
      (pairfile ? `pairfile="${pairfile}"\n` : ''),
  );
  return {
    ...loadConfig({ defaultsPath, configPath, env: {} }),
    defaultsPath,
    configPath,
    socket,
  };
}

async function archiveEnrolledFacade(
  tls: Awaited<ReturnType<typeof facadeTls>>,
  homeSettings: Awaited<ReturnType<typeof recoveryConfig>>,
  archive: string,
) {
  const oldSettings = await recoveryConfig(tls.dir, 'original', 'facade');
  const retired = await enrollOriginalFacade(tls, homeSettings, oldSettings);
  const original = await facadeProcess(
    oldSettings.configPath,
    'facade: link/local admin ready',
    [],
    { entrypoint: 'tests/fixtures/listener-child.ts' },
  );
  try {
    const status = await adminCall(oldSettings.socket, 'status');
    assertEquals(status.body.result.enrolled, true);
    const port = await original.port('client');
    const publicBackup = await fetch(`http://127.0.0.1:${port}/v1/backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ destination: archive }),
    });
    assertEquals(publicBackup.status, 404);
    await publicBackup.body?.cancel();
    await assertRejects(() => Deno.stat(archive), Deno.errors.NotFound);

    const backup = await operatorCommand(oldSettings.configPath, 'sh', [
      'communico',
      'backup',
      archive,
    ]).output();
    assertEquals(backup.code, 0, new TextDecoder().decode(backup.stderr));
    const result = JSON.parse(new TextDecoder().decode(backup.stdout));
    assertEquals(result.path, archive);
    assertEquals(result.encryption, 'none');
    return retired;
  } finally {
    await original.stop();
  }
}

async function enrollOriginalFacade(
  tls: Awaited<ReturnType<typeof facadeTls>>,
  homeSettings: Awaited<ReturnType<typeof recoveryConfig>>,
  oldSettings: Awaited<ReturnType<typeof recoveryConfig>>,
) {
  const home = await openStore(homeSettings.config.store, { schemas });
  try {
    const old = await openStore(oldSettings.config.store, { schemas });
    try {
      const tenant = await openTenant(home, server, { create: true });
      const homePairs = new Pairings(
        await home.server(),
        tenant.signer(),
        tenant.publicB64,
        tls.homePin,
      );
      const db = await old.server();
      const identity = await initializeNode(db, server, node);
      const oldPairs = new Pairings(
        db,
        identity.signer(),
        identity.publicKey,
        tls.facadePin,
        identity,
      );
      const pending = await homePairs.create({
        node,
        url,
        facadePin: tls.facadePin,
        expires: Date.now() + 600_000,
        required: [...LINK_CAPABILITIES],
      });
      await oldPairs.accept(pending);
      const transcript = await oldPairs.challenge(
        pending.id,
        pending.secret,
        tls.homePin,
      );
      const grant = await homePairs.grant(pending.id, transcript);
      await homePairs.confirm(
        pending.id,
        await oldPairs.complete(pending.id, grant, tls.homePin),
      );
      await enrolledTenant(old, oldPairs, server, node);
      return pending.id;
    } finally {
      await old.close();
    }
  } finally {
    await home.close();
  }
}

async function assertBackupUnavailable(socket: string, destination: string) {
  const { status, body } = await adminCall(socket, 'backup', { destination });
  assertEquals(status, 503, JSON.stringify(body));
  assertEquals(body, {
    ok: false,
    error: {
      code: 'UNAVAILABLE',
      message: 'facade backup requires active enrollment',
    },
  });
  await assertRejects(() => Deno.stat(destination), Deno.errors.NotFound);
}

Deno.test('facade backup readiness: demands a live granted tenant', async function backupReadiness() {
  const error = await assertRejects(
    () =>
      requireFacadeBackupReady({
        grantedTenant: () => Promise.resolve(null),
      }),
    AdminError,
    'facade backup requires active enrollment',
  );
  assertEquals(error.code, 'UNAVAILABLE');
  assertEquals(error.status, 503);
});

Deno.test('facade backup CLI: unenrolled facade refuses backup on its admin socket', async function backupBeforeEnrollment() {
  const tls = await facadeTls();
  try {
    const settings = await recoveryConfig(tls.dir, 'unpaired', 'facade');
    const facade = await facadeProcess(
      settings.configPath,
      'facade: link/local admin ready',
      [],
      { entrypoint: 'tests/fixtures/listener-child.ts' },
    );
    try {
      const status = await adminCall(settings.socket, 'status');
      assertEquals(status.body.result.enrolled, false);
      const invalid = await adminCall(settings.socket, 'backup', {
        destination: '',
      });
      assertEquals(invalid.status, 400, JSON.stringify(invalid.body));
      assertEquals(invalid.body.error.code, 'BAD_REQUEST');
      await assertBackupUnavailable(settings.socket, join(tls.dir, 'refused'));
    } finally {
      await facade.stop();
    }
  } finally {
    await tls.close();
  }
});

Deno.test('facade restore CLI: replace retires the grant and only releases a bound pending pairing', async function replacePending() {
  const tls = await facadeTls();
  const archive = join(tls.dir, 'archive');
  const output = join(tls.dir, 'replacement.json');
  try {
    const saved = await recoveryConfig(tls.dir, 'home-store', 'home');
    const retired = await archiveEnrolledFacade(tls, saved, archive);
    const home = await facadeProcess(
      saved.configPath,
      'federation: disabled',
      [],
      {
        entrypoint: 'tests/fixtures/listener-child.ts',
      },
    );
    let replacement: { id: string; digest: string };
    try {
      const args = [
        retired,
        archive,
        node,
        url,
        tls.facadePin,
        String(Date.now() + 600_000),
        output,
      ];
      const missing = await operatorCommand(saved.configPath, 'sh', [
        'communico',
        'home',
        'replace',
        ...args,
      ]).output();
      assertEquals(missing.code, 2);
      assertMatch(new TextDecoder().decode(missing.stderr), /--fenced/);
      const status = await adminCall(saved.socket, 'facade/status');
      assertEquals(
        status.body.result.map(({ state }: { state: string }) => state),
        ['paired'],
      );
      await assertRejects(() => Deno.stat(output), Deno.errors.NotFound);
      const broken = args.slice();
      broken[1] = join(tls.dir, 'no-such-archive');
      const failed = await operatorCommand(saved.configPath, 'sh', [
        'communico',
        'home',
        'replace',
        ...broken,
        '--fenced',
      ]).output();
      assertEquals(failed.code, 1);
      await assertRejects(() => Deno.stat(output), Deno.errors.NotFound);
      const valid = await operatorCommand(saved.configPath, 'sh', [
        'communico',
        'home',
        'replace',
        ...args,
        '--fenced',
      ]).output();
      assertEquals(valid.code, 0, new TextDecoder().decode(valid.stderr));
      replacement = JSON.parse(new TextDecoder().decode(valid.stdout));
      const read = JSON.parse(await Deno.readTextFile(output));
      assertEquals(read.id, replacement.id);
      assert(
        read.required.some((cap: unknown) =>
          JSON.stringify(cap) === JSON.stringify(RESTORE_SEAL_CAPABILITY)
        ),
      );
      assertEquals((await Deno.stat(output)).mode! & 0o777, 0o600);
    } finally {
      await home.stop();
    }
    const store = await openStore(saved.config.store, { schemas });
    try {
      const db = await store.server();
      assertEquals(
        await db.query(
          'SELECT state,retired_ms,restore_retirement_pending FROM facade_pairings WHERE id=?',
          [retired],
        ),
        [{ state: 'revoked', retired_ms: null, restore_retirement_pending: 1 }],
      );
      assertEquals(
        await db.query(
          'SELECT b.archive,b.retired,p.state FROM facade_restore_bindings b JOIN facade_pairings p ON p.id=b.replacement WHERE b.replacement=?',
          [replacement.id],
        ),
        [{ archive: replacement.digest, retired, state: 'pending' }],
      );
    } finally {
      await store.close();
    }
  } finally {
    await tls.close();
  }
});

Deno.test(
  'facade restore CLI: the prepared store serves locally before enrolled Matrix takes over',
  async function restoreThenEnroll(t) {
    const tls = await facadeTls();
    const archive = join(tls.dir, 'archive');
    const bundle = join(tls.dir, 'new-pairing.json');
    const testProcess = { entrypoint: 'tests/fixtures/listener-child.ts' };
    let restored: Awaited<ReturnType<typeof facadeProcess>> | undefined;
    let home: Awaited<ReturnType<typeof facadeProcess>> | undefined;
    try {
      const saved = await recoveryConfig(
        tls.dir,
        'home-store',
        'home',
        url,
        bundle,
      );
      const target = await recoveryConfig(
        tls.dir,
        'target',
        'facade',
        'https://127.0.0.1:0',
      );
      const retired = await archiveEnrolledFacade(tls, saved, archive);
      const restore = await operatorCommand(target.configPath, 'deno', [
        'task',
        'facade-restore',
        '--',
        archive,
        '--fenced',
      ]).output();
      assertEquals(restore.code, 0, new TextDecoder().decode(restore.stderr));
      const summary = JSON.parse(new TextDecoder().decode(restore.stdout));
      const report = JSON.parse(await Deno.readTextFile(summary.reportPath));
      assertEquals(report.facadeLog.archiveDigest, summary.archive);
      restored = await facadeProcess(
        target.configPath,
        'facade: link/local admin ready',
        [],
        testProcess,
      );
      const port = await restored.port('client');
      const link = await restored.port('link');
      const before = await adminCall(target.socket, 'status');
      assertEquals(before.body.result.matrix, true);
      assertEquals(before.body.result.enrolled, false);
      assertEquals(before.body.result.streams, []);
      await assertBackupUnavailable(target.socket, join(tls.dir, 'refused'));
      const origin = `http://127.0.0.1:${port}`;
      await t.step(
        'local unauthenticated client versions',
        async function versions() {
          const response = await fetch(`${origin}/_matrix/client/versions`);
          const body = await response.json();
          assertEquals(response.status, 200, JSON.stringify(body));
          assertEquals(
            body.unstable_features['org.matrix.simplified_msc3575'],
            true,
          );
          assert(Array.isArray(body.versions));
        },
      );
      for (const version of ['v3', 'r0']) {
        await t.step(
          `local unauthenticated ${version} login discovery`,
          async function loginFlows() {
            const path = `${origin}/_matrix/client/${version}/login`;
            const response = await fetch(path);
            const body = await response.json();
            assertEquals(response.status, 200, JSON.stringify(body));
            assertEquals(body, { flows: [] });
            const write = await fetch(path, { method: 'POST' });
            assertEquals(write.status, 503);
            assertEquals((await write.json()).errcode, 'M_UNAVAILABLE');
          },
        );
      }
      await t.step(
        'local unauthenticated well-known client discovery',
        async function clientDiscovery() {
          const response = await fetch(`${origin}/.well-known/matrix/client`);
          const body = await response.json();
          assertEquals(response.status, 200, JSON.stringify(body));
          assertEquals(body, {
            'm.homeserver': { base_url: 'https://restore-cli.test' },
          });
        },
      );
      const sync = await fetch(
        `http://127.0.0.1:${port}/_matrix/client/v3/sync`,
      );
      assertEquals(sync.status, 401);
      await sync.body?.cancel();
      assertEquals(
        (await adminCall(target.socket, 'facade/initialize')).status,
        200,
      );
      home = await facadeProcess(
        saved.configPath,
        'federation: disabled',
        [],
        testProcess,
      );
      const replaced = await operatorCommand(saved.configPath, 'sh', [
        'communico',
        'home',
        'replace',
        retired,
        archive,
        node,
        `https://127.0.0.1:${link}`,
        tls.facadePin,
        String(Date.now() + 600_000),
        bundle,
        '--fenced',
      ]).output();
      assertEquals(replaced.code, 0, new TextDecoder().decode(replaced.stderr));
      const replacement = JSON.parse(new TextDecoder().decode(replaced.stdout));
      assertEquals(replacement.digest, summary.archive);
      assertEquals(
        (await adminCall(target.socket, 'facade/accept', {
          bundlefile: bundle,
        }))
          .status,
        200,
      );
      const poll = new AbortController();
      try {
        await bounded((async function waitForConfirmedReplacement() {
          while (!poll.signal.aborted) {
            const status = await adminCall(saved.socket, 'facade/status');
            if (
              status.body.result.some((
                { id, state }: { id: string; state: string },
              ) => id === replacement.id && state === 'paired')
            ) return;
            await pause(20);
          }
        })());
      } finally {
        poll.abort();
      }
      assertEquals(
        (await adminCall(target.socket, 'status')).body.result.enrolled,
        true,
      );
      const versions = await fetch(
        `http://127.0.0.1:${port}/_matrix/client/versions`,
      );
      assertEquals(versions.status, 200);
      await versions.body?.cancel();
    } finally {
      await home?.stop();
      await restored?.stop();
      const blobs = restoreArchiveRoot(join(tls.dir, 'target'));
      await Deno.chmod(blobs, 0o700).catch(function ignoreAbsentArchive(error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      });
      await tls.close();
    }
  },
);
