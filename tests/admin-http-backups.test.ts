import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import type { AdminEventTopic } from '#engine/admin/events.ts';
import {
  answerKitChallenge,
  formatRecoveryKit,
  generateRecoveryKit,
  generateWriterKeyPair,
  type RecoveryChecklist,
  type RecoveryKit,
} from '#engine/backup/automated/kit.ts';
import { LocalBackupAdapter } from '#engine/backup/automated/repository.ts';
import type { RetentionPolicy } from '#engine/backup/automated/retention-policy.ts';
import {
  AutomatedBackupRuntime,
  type CaptureSource,
} from '#engine/backup/automated/runtime.ts';
import type { DestinationSchedule } from '#engine/backup/automated/schedule.ts';
import { BackupStateStore } from '#engine/backup/automated/state.ts';
import { setConfigForTests } from '#engine/config.ts';
import { createAdminHttpHandler } from '#root/api/admin-http/index.ts';
import { startAdminHttp } from '#root/api/admin-http/listener.ts';
import { ServerLifetime } from '#root/api/server-lifetime.ts';
import { startHttp } from '#tests/http-app.ts';
import {
  b2Authorization,
  b2Endpoint,
  b2Keys,
  b2Token,
  readPermissions,
} from './b2-fixtures.ts';

const SERVER = 'admin.example';
const OPERATOR = `@operator:${SERVER}`;
const PASSWORD = 'test-password';
const encoder = new TextEncoder();

const schedule: DestinationSchedule = {
  rule: { kind: 'interval', intervalMinutes: 15 },
  timeZone: 'UTC',
  enabled: true,
};
const retention: RetentionPolicy = {
  recent: 10,
  hourly: 0,
  daily: 0,
  weekly: 0,
  monthly: 0,
  timeZone: 'UTC',
};

Deno.test('admin HTTP backups expose authenticated, trusted, redacted runtime operations', async (t) => {
  setConfigForTests({
    server: { name: SERVER },
    admin: { users: [OPERATOR], http: { bind: '127.0.0.1', port: 0 } },
  });
  const root = await Deno.makeTempDir({ prefix: 'admin-http-backups-' });
  const http = await startHttp();
  const lifetime = new ServerLifetime();
  let listener: ReturnType<typeof startAdminHttp> = null;
  let runtime: AutomatedBackupRuntime | undefined;
  try {
    await http.registerTestUser('operator', PASSWORD);
    let revision = 0;
    const captureOptions: boolean[] = [];
    const capture: CaptureSource = (
      { destinationId, cutAt, includeManagedHttpsKeys },
    ) => {
      captureOptions.push(includeManagedHttpsKeys);
      return Promise.resolve({
        cutAt,
        items: [{
          path: `rooms/${destinationId}/events`,
          scope: `room-${destinationId}`,
          plaintext: encoder.encode(`revision-${revision++}`),
        }],
        counts: { rooms: 1, accounts: 1, media: 0 },
        configCategories: ['server', 'rooms'],
      });
    };
    const notificationCalls: string[] = [];
    const fetcher: typeof fetch = (input) => {
      notificationCalls.push(String(input));
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const store = await BackupStateStore.open(join(root, 'state'));
    runtime = await AutomatedBackupRuntime.open({
      store,
      capture,
      notificationSinks: { fetch: fetcher },
    });
    listener = startAdminHttp(http.app, lifetime, {
      version: 'test-version',
      backups: runtime,
    });
    assert(listener);
    const topics: AdminEventTopic[] = [];
    listener.events.subscribe((event) => {
      if (event.type === 'changed') topics.push(event.topic);
    });
    const base = `http://127.0.0.1:${listener.server.addr.port}`;
    const { token } = await login(base);
    let b2Calls = 0;
    const handler = createAdminHttpHandler(http.app, {
      events: listener.events,
      version: 'test-version',
      backups: runtime,
      b2Fetch: () => {
        b2Calls++;
        if (b2Calls === 2) {
          return Promise.resolve(
            Response.json(b2Authorization(readPermissions)),
          );
        }
        if (b2Calls === 3) {
          return Promise.reject(
            new Error(`${b2Token} ${b2Keys.applicationKey}`),
          );
        }
        return Promise.resolve(Response.json(b2Authorization()));
      },
    });

    const responseBody = async function responseBody(
      response: Response,
      expected: number,
      description: string,
    ) {
      const text = await response.text();
      const result = text === '' ? null : JSON.parse(text);
      assertEquals(
        response.status,
        expected,
        `${description}: ${JSON.stringify(result)}`,
      );
      return result;
    };

    const call = async function call(
      path: string,
      method = 'GET',
      body?: unknown,
      status = 200,
    ) {
      const response = await fetch(`${base}/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return await responseBody(response, status, `${method} ${path}`);
    };

    const callAt = async function callAt(
      origin: string,
      path: string,
      method = 'POST',
      body?: unknown,
      status = 200,
      peerAddress?: string,
    ) {
      const info = peerAddress === undefined ? undefined : {
        remoteAddr: {
          transport: 'tcp',
          hostname: peerAddress,
          port: 4321,
        },
      } as Deno.ServeHandlerInfo;
      const response = await handler(
        new Request(`${origin}/api/v1${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(peerAddress === undefined
              ? {}
              : { Host: new URL(origin).host }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        info,
      );
      return await responseBody(
        response,
        status,
        `${method} ${origin}${path}`,
      );
    };

    const mutate = async function mutate(
      path: string,
      method = 'POST',
      body?: unknown,
      status = 200,
    ) {
      const before = topics.length;
      const result = await call(path, method, body, status);
      assertEquals(topics.length, before + 1, `missing event for ${path}`);
      assertEquals(topics.at(-1), 'backups');
      return result;
    };

    const rejected = async function rejected(
      path: string,
      method = 'POST',
      body?: unknown,
      status = 400,
    ) {
      const before = topics.length;
      const result = await call(path, method, body, status);
      assertEquals(topics.length, before, `unexpected event for ${path}`);
      return result;
    };

    const readOnly = async function readOnly(
      path: string,
      method = 'GET',
      body?: unknown,
      status = 200,
    ) {
      const before = topics.length;
      const result = await call(path, method, body, status);
      assertEquals(topics.length, before, `unexpected event for ${path}`);
      return result;
    };

    let firstKit!: RecoveryKit;
    let firstPointId!: string;

    await t.step(
      'discovery and every backup route require the expected authentication',
      async () => {
        const discovery = await fetch(base + '/api/v1/discovery');
        const advertised = await responseBody(discovery, 200, 'discovery');
        assert(advertised.features.includes('backups'));
        const withoutBackups = createAdminHttpHandler(http.app, {
          events: listener!.events,
          version: 'test-version',
        });
        const absent = await withoutBackups(
          new Request(base + '/api/v1/discovery'),
        );
        assert(
          !(await responseBody(absent, 200, 'discovery')).features.includes(
            'backups',
          ),
        );
        const routes: [string, string][] = [
          ['GET', '/backups/status'],
          ['POST', '/backups/b2/buckets'],
          ['PUT', '/backups/options'],
          ['POST', '/backups/kit/challenge'],
          ['POST', '/backups/kit/confirm'],
          ['GET', '/backups/kit/checklist'],
          ['POST', '/backups/kit/rotate'],
          ['POST', '/backups/destinations'],
          ['PATCH', '/backups/destinations/id'],
          ['POST', '/backups/destinations/id/test-readonly'],
          ['POST', '/backups/destinations/id/test-writer'],
          ['POST', '/backups/destinations/id/run'],
          ['POST', '/backups/destinations/id/pause'],
          ['POST', '/backups/destinations/id/resume'],
          ['POST', '/backups/destinations/id/cancel'],
          ['POST', '/backups/destinations/id/scrub'],
          ['POST', '/backups/destinations/id/drill'],
          ['DELETE', '/backups/destinations/id'],
          ['POST', '/backups/destinations/id/erase'],
          ['GET', '/backups/destinations/id/points'],
          ['POST', '/backups/destinations/id/points/point/pin'],
          ['POST', '/backups/destinations/id/points/point/unpin'],
          ['POST', '/backups/destinations/id/compare'],
          ['PUT', '/backups/notifications'],
          ['POST', '/backups/notifications/test'],
        ];
        for (const [method, path] of routes) {
          const response = await fetch(`${base}/api/v1${path}`, {
            method,
            headers: { Origin: base },
            body: method === 'GET' ? undefined : '{}',
          });
          const result = await responseBody(
            response,
            401,
            `unauthenticated ${method} ${path}`,
          );
          assertEquals(result.code, 'unauthenticated');
        }
        assertEquals(topics, []);
        const status = await readOnly('/backups/status');
        assertEquals(status.anchor, null);
        assertEquals(status.includeManagedHttpsKeys, false);
      },
    );

    await t.step(
      'B2 discovery is trusted, read-only and checks writer permissions',
      async () => {
        const path = '/backups/b2/buckets';
        const before = store.state;
        const events = topics.length;
        await callAt(base, path, 'POST', b2Keys, 403, '192.0.2.10');
        const https = 'https://admin.example';
        await callAt(
          https,
          path,
          'POST',
          { ...b2Keys, endpoint: b2Endpoint },
          400,
        );
        await callAt(
          https,
          path,
          'POST',
          { ...b2Keys, applicationKey: 123 },
          400,
        );
        assertEquals(b2Calls, 0);
        assertEquals(await callAt(https, path, 'POST', b2Keys), {
          endpoint: b2Endpoint,
          region: 'us-west-001',
          buckets: ['home-backups'],
          namePrefix: 'home/',
        });
        const denied = await callAt(https, path, 'POST', b2Keys, 400);
        assertStringIncludes(denied.message, 'writeFiles');
        const failed = await callAt(https, path, 'POST', b2Keys, 400);
        assertEquals(failed.code, 'b2_discovery_failed');
        assert(!JSON.stringify(failed).includes(b2Token));
        assert(!JSON.stringify(failed).includes(b2Keys.applicationKey));
        assertEquals(store.state, before);
        assertEquals(topics.length, events);
      },
    );

    await t.step(
      'managed HTTPS backup options require booleans and persist across on/off toggles',
      async () => {
        await rejected('/backups/options', 'PUT', {});
        await rejected('/backups/options', 'PUT', {
          includeManagedHttpsKeys: 'true',
        });
        await rejected('/backups/options', 'PUT', {
          includeManagedHttpsKeys: true,
          unknown: false,
        });
        assertEquals(captureOptions, []);

        const enabled = await mutate('/backups/options', 'PUT', {
          includeManagedHttpsKeys: true,
        });
        assertEquals(enabled, { includeManagedHttpsKeys: true });
        assertEquals(
          (await readOnly('/backups/status')).includeManagedHttpsKeys,
          true,
        );
        const disabled = await mutate('/backups/options', 'PUT', {
          includeManagedHttpsKeys: false,
        });
        assertEquals(disabled, { includeManagedHttpsKeys: false });
        assertEquals(
          (await readOnly('/backups/status')).includeManagedHttpsKeys,
          false,
        );
        await mutate('/backups/options', 'PUT', {
          includeManagedHttpsKeys: true,
        });
        assertEquals(
          JSON.parse(
            await Deno.readTextFile(join(store.stateDir, 'state.json')),
          )
            .includeManagedHttpsKeys,
          true,
        );
      },
    );

    await t.step(
      'kit setup requires a public recipient and trusted transport',
      async () => {
        const client = await clientRecoveryKit();
        const privateRecipient = await rejected(
          '/backups/kit/challenge',
          'POST',
          {
            recipient: client.identity,
          },
        );
        assertEquals(privateRecipient.code, 'recovery_identity_not_allowed');
        assert(!JSON.stringify(privateRecipient).includes(client.identity));
        await rejected('/backups/kit/challenge', 'POST', {
          recipient: 'not-a-recipient',
        });
        await rejected('/backups/kit/challenge', 'POST', {
          recipient: 'age1invalid',
        });
        assertEquals((await readOnly('/backups/status')).anchor, null);
        const beforeLan = topics.length;
        const lan = await callAt(
          'http://192.168.1.20:8009',
          '/backups/kit/challenge',
          'POST',
          { recipient: client.recipient },
          403,
        );
        assertEquals(lan.code, 'trusted_transport_required');
        assertStringIncludes(lan.message, 'SSH loopback forward');
        assertStringIncludes(lan.message, 'HTTPS');
        assertEquals(topics.length, beforeLan);

        const spoofedLoopback = await callAt(
          'http://localhost:8009',
          '/backups/kit/challenge',
          'POST',
          { recipient: client.recipient },
          403,
          '192.0.2.10',
        );
        assertEquals(spoofedLoopback.code, 'trusted_transport_required');
        assertEquals(topics.length, beforeLan);

        const beforeLoopback = topics.length;
        const challenge = await callAt(
          'http://localhost:8009',
          '/backups/kit/challenge',
          'POST',
          { recipient: client.recipient },
          200,
          '127.0.0.1',
        );
        assertEquals(topics.length, beforeLoopback + 1);
        assert(!Object.hasOwn(challenge, 'kit'));
        assert(!JSON.stringify(challenge).includes(client.identity));
        assertEquals(challenge.checklist.recipient, client.recipient);
        const response = await answerKitChallenge(
          challenge.encryptedChallenge,
          client.identity,
        );
        await mutate('/backups/kit/confirm', 'POST', {
          challengeId: challenge.challengeId,
          response,
        });
        firstKit = recoveryKitFromChecklist(
          challenge.checklist,
          client.identity,
        );
        assertEquals(
          (await readOnly('/backups/kit/checklist')).checklist,
          challenge.checklist,
        );
        const status = await readOnly('/backups/status');
        assertEquals(status.anchor.status, 'active');
        assert(!Object.hasOwn(status.anchor, 'writerPrivateKeyPkcs8B64'));
        assert(!Object.hasOwn(status, 'indexKeyB64'));
      },
    );

    await t.step(
      'verified activation saves only a working destination',
      async () => {
        const path = '/backups/destinations';
        const input = {
          name: 'Local storage',
          id: 'verified',
          target: localTarget(join(root, 'verified')),
          schedule,
          retention,
          verifyWriter: true,
        };
        const invalid = { ...input.target, expectedDev: 987654321 };
        await rejected(path, 'POST', { ...input, verifyWriter: 'yes' });
        const error = await rejected(path, 'POST', {
          ...input,
          target: invalid,
        });
        assertEquals(error.code, 'writer_verification_failed');
        assert(!JSON.stringify(error).includes(root));
        assertEquals(store.state.destinations, []);
        const created = await mutate(path, 'POST', input, 201);
        assertEquals(created.destination.enabled, true);
        assert(!Object.hasOwn(created.destination, 'verifyWriter'));
        const before = store.state;
        const update = path + '/verified';
        await rejected(update, 'PATCH', { verifyWriter: true });
        await rejected(update, 'PATCH', {
          target: invalid,
          verifyWriter: true,
        });
        assertEquals(store.state, before);
        await mutate(update, 'PATCH', { enabled: false });
        const activation = await mutate(update, 'PATCH', {
          enabled: true,
          verifyWriter: true,
        });
        assertEquals(activation.destination.enabled, true);
        await mutate(update, 'DELETE', undefined, 204);
      },
    );

    await t.step(
      'destination configuration is validated and credentials are redacted',
      async () => {
        const added = await mutate('/backups/destinations', 'POST', {
          id: 'offsite',
          name: 'Offsite repository',
          target: localTarget(join(root, 'repository')),
          schedule,
          retention,
        }, 201);
        assertEquals(added.destination.id, 'offsite');
        assertEquals(added.destination.warning, 'Only on this machine');
        const s3 = await mutate('/backups/destinations', 'POST', {
          id: 's3',
          name: 'S3 repository',
          target: {
            kind: 's3',
            config: {
              endpoint: 'https://s3.example.test',
              bucket: 'backups',
              region: 'test-1',
              accessKeyId: 'access-id',
              secretAccessKey: 's3-secret',
              sessionToken: 's3-session',
            },
          },
          schedule,
          retention,
        }, 201);
        assert(!JSON.stringify(s3).includes('s3-secret'));
        assert(!JSON.stringify(s3).includes('s3-session'));
        const status = await readOnly('/backups/status');
        assert(!JSON.stringify(status).includes('s3-secret'));
        assert(!JSON.stringify(status).includes('s3-session'));
        await mutate('/backups/destinations/s3', 'DELETE', undefined, 204);

        const identity = 'AGE-SECRET-KEY-1EXAMPLE';
        const rejectedIdentity = await rejected(
          '/backups/destinations',
          'POST',
          {
            name: 'Invalid',
            target: {
              kind: 'webdav',
              config: {
                baseUrl: 'https://dav.example.test/backups',
                password: identity,
              },
            },
            schedule,
            retention,
          },
        );
        assertEquals(rejectedIdentity.code, 'recovery_identity_not_allowed');
        assert(!JSON.stringify(rejectedIdentity).includes(identity));
        await rejected('/backups/destinations', 'POST', {
          name: 'Invalid schedule',
          target: localTarget(join(root, 'invalid')),
          schedule: {
            ...schedule,
            rule: { kind: 'interval', intervalMinutes: 0 },
          },
          retention,
        });
        await rejected('/backups/destinations', 'POST', {
          name: 'Oversized interval',
          target: localTarget(join(root, 'invalid-oversized')),
          schedule: {
            ...schedule,
            rule: {
              kind: 'interval',
              intervalMinutes: Number.MAX_SAFE_INTEGER,
            },
          },
          retention,
        });
        await rejected('/backups/destinations', 'POST', {
          name: 'String enabled flag',
          target: localTarget(join(root, 'invalid-enabled')),
          schedule: { ...schedule, enabled: 'false' },
          retention,
        });
        await rejected('/backups/destinations', 'POST', {
          name: 'Missing time zone',
          target: localTarget(join(root, 'invalid-time-zone')),
          schedule: { rule: schedule.rule, enabled: true },
          retention,
        });
      },
    );

    await t.step(
      'capability checks, runs, pause/resume, cancel, scrub and pins emit only for mutations',
      async () => {
        const writer = await readOnly(
          '/backups/destinations/offsite/test-writer',
          'POST',
          {},
        );
        assert(writer.report.ok);
        const readonly = await readOnly(
          '/backups/destinations/offsite/test-readonly',
          'POST',
          {},
        );
        assert(readonly.report.ok);
        const run = await mutate('/backups/destinations/offsite/run', 'POST', {
          kind: 'manual',
          label: 'manual-one',
        });
        assertEquals(run.job.phase, 'published');
        assertEquals(captureOptions, [true]);
        firstPointId = runtime!.store.state.destinations[0].runtime
          .lastProtectedPointId!;
        assert(firstPointId);
        await mutate('/backups/destinations/offsite/pause', 'POST', {});
        assert((await readOnly('/backups/status')).destinations[0].paused);
        await mutate('/backups/destinations/offsite/resume', 'POST', {});
        assert(!(await readOnly('/backups/status')).destinations[0].paused);
        assertEquals(
          (await readOnly('/backups/destinations/offsite/cancel', 'POST', {}))
            .cancelled,
          false,
        );
        const scrub = await mutate(
          '/backups/destinations/offsite/scrub',
          'POST',
          {
            pointId: firstPointId,
          },
        );
        assert(scrub.scrub.ok);
        await mutate(
          `/backups/destinations/offsite/points/${firstPointId}/pin`,
          'POST',
          {},
        );
        assert(
          (await readOnly('/backups/destinations/offsite/points')).points[0]
            .pinned,
        );
        await mutate(
          `/backups/destinations/offsite/points/${firstPointId}/unpin`,
          'POST',
          {},
        );
        const timeline = await readOnly('/backups/destinations/offsite/points');
        assertEquals(timeline.points.length, 1);
        assertEquals(timeline.points[0].pointId, firstPointId);
        assertEquals(timeline.retentionPreview.keepingCount, 1);
        const comparison = await readOnly(
          '/backups/destinations/offsite/compare',
          'POST',
          { olderId: firstPointId, newerId: firstPointId },
        );
        assertEquals(comparison.comparison.totalBytesDelta, 0);
      },
    );

    await t.step(
      'practice restore consumes kit text transiently and rejects plain LAN HTTP',
      async () => {
        const kitText = formatRecoveryKit(firstKit);
        const malformed = await rejected(
          '/backups/destinations/offsite/drill',
          'POST',
          { pointId: firstPointId, kit: 'not-json ' + firstKit.identity },
        );
        assertEquals(malformed.code, 'invalid_recovery_kit');
        assert(!JSON.stringify(malformed).includes(firstKit.identity));
        const beforeLan = topics.length;
        const lan = await callAt(
          'http://10.0.0.20:8009',
          '/backups/destinations/offsite/drill',
          'POST',
          { pointId: firstPointId, kit: kitText },
          403,
        );
        assertEquals(lan.code, 'trusted_transport_required');
        assertEquals(topics.length, beforeLan);
        const drilled = await mutate(
          '/backups/destinations/offsite/drill',
          'POST',
          {
            pointId: firstPointId,
            kit: kitText,
          },
        );
        assert(drilled.drill.ok);
        assert(!JSON.stringify(drilled).includes(firstKit.identity));
        const persisted = await Deno.readTextFile(
          join(store.stateDir, 'state.json'),
        );
        assert(!persisted.includes(firstKit.identity));
        assert(!persisted.includes('AGE-SECRET-KEY-'));
      },
    );

    await t.step(
      'destination updates and notification tests preserve secret redaction',
      async () => {
        const updated = await mutate('/backups/destinations/offsite', 'PATCH', {
          name: 'Renamed repository',
          retention: { ...retention, recent: 12 },
        });
        assertEquals(updated.destination.name, 'Renamed repository');
        assertEquals(updated.destination.retention.recent, 12);
        await mutate('/backups/notifications', 'PUT', {
          channels: [{
            id: 'webhook',
            kind: 'webhook',
            url: 'https://notifications.example.test/hook',
            bearerToken: 'hook-secret',
          }],
          heartbeat: {
            url: 'https://notifications.example.test/heartbeat',
            bearerToken: 'heartbeat-secret',
          },
          staleAfterMs: 60_000,
        });
        const delivered = await readOnly(
          '/backups/notifications/test',
          'POST',
          {
            destinationId: 'offsite',
          },
        );
        assert(delivered.deliveries[0].ok);
        assert(notificationCalls.includes(
          'https://notifications.example.test/hook',
        ));
        const statusText = JSON.stringify(await readOnly('/backups/status'));
        assert(!statusText.includes('hook-secret'));
        assert(!statusText.includes('heartbeat-secret'));
        await rejected('/backups/notifications', 'PUT', {
          channels: [{ id: 'bad', kind: 'unknown' }],
        });
      },
    );

    await t.step(
      'HTTPS rotation, maintenance points, comparison and transient new-kit drill',
      async () => {
        const client = await clientRecoveryKit();
        const before = topics.length;
        const rotated = await callAt(
          'https://admin.example',
          '/backups/kit/rotate',
          'POST',
          { recipient: client.recipient },
        );
        assertEquals(topics.length, before + 1);
        assert(!Object.hasOwn(rotated, 'kit'));
        assert(!JSON.stringify(rotated).includes(client.identity));
        const response = await answerKitChallenge(
          rotated.encryptedChallenge,
          client.identity,
        );
        await mutate('/backups/kit/confirm', 'POST', {
          challengeId: rotated.challengeId,
          response,
        });
        const rotatedKit = recoveryKitFromChecklist(
          rotated.checklist,
          client.identity,
        );
        const status = await readOnly('/backups/status');
        assertEquals(status.anchor.epoch, 2);
        assertEquals(status.anchor.retiredEpochs.length, 1);
        const run = await mutate('/backups/destinations/offsite/run', 'POST', {
          kind: 'maintenance',
          label: 'before-upgrade',
          maintenanceLinkId: 'maintenance-1',
        });
        assertEquals(run.job.phase, 'published');
        const secondPointId = runtime!.store.state.destinations[0].runtime
          .lastProtectedPointId!;
        assert(secondPointId !== firstPointId);
        const timeline = await readOnly('/backups/destinations/offsite/points');
        assertEquals(timeline.points.length, 2);
        const comparison = await readOnly(
          '/backups/destinations/offsite/compare',
          'POST',
          { olderId: firstPointId, newerId: secondPointId },
        );
        assertEquals(comparison.comparison.roomsDelta, 0);
        const beforeDrill = topics.length;
        const drilled = await callAt(
          'https://admin.example',
          '/backups/destinations/offsite/drill',
          'POST',
          { pointId: secondPointId, kit: formatRecoveryKit(rotatedKit) },
        );
        assertEquals(topics.length, beforeDrill + 1);
        assert(drilled.drill.ok);
        assert(!JSON.stringify(drilled).includes(rotatedKit.identity));
        const persisted = await Deno.readTextFile(
          join(store.stateDir, 'state.json'),
        );
        assert(!persisted.includes(firstKit.identity));
        assert(!persisted.includes(rotatedKit.identity));
      },
    );

    await t.step(
      'client abort unblocks an in-flight HTTP run request',
      async () => {
        const uploadStarted = Promise.withResolvers<void>();
        const releaseUpload = Promise.withResolvers<void>();
        const original = LocalBackupAdapter.prototype.putObject;
        let blocked = false;
        LocalBackupAdapter.prototype.putObject = async function (id, bytes) {
          if (
            this.root === join(root, 'repository') &&
            id.startsWith('object-') && !blocked
          ) {
            blocked = true;
            uploadStarted.resolve();
            await releaseUpload.promise;
          }
          return await original.call(this, id, bytes);
        };
        try {
          const controller = new AbortController();
          const pending = handler(
            new Request(`${base}/api/v1/backups/destinations/offsite/run`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}` },
              body: '{}',
              signal: controller.signal,
            }),
          );
          await uploadStarted.promise;
          controller.abort(new Error('client disconnected'));
          releaseUpload.resolve();
          const run = await responseBody(
            await pending,
            200,
            'aborted in-flight run',
          );
          assertEquals(run.job.phase, 'interrupted');
        } finally {
          releaseUpload.resolve();
          LocalBackupAdapter.prototype.putObject = original;
        }
      },
    );

    await t.step(
      'remove retains disconnected data and erase clears only a clean destination',
      async () => {
        const adapter = new LocalBackupAdapter(join(root, 'repository'));
        await mutate('/backups/destinations/offsite', 'DELETE', undefined, 204);
        assertEquals((await adapter.listCommits()).length, 2);
        assert((await readOnly('/backups/status')).catalog.length >= 2);
        const reattached = await mutate('/backups/destinations', 'POST', {
          id: 'offsite',
          name: 'Verified reconnection',
          target: localTarget(join(root, 'repository')),
          schedule,
          retention,
        }, 201);
        assertEquals(reattached.destination.runtime.sequence, 2);

        await mutate('/backups/destinations', 'POST', {
          id: 'disposable',
          name: 'Disposable repository',
          target: localTarget(join(root, 'disposable')),
          schedule,
          retention,
        }, 201);
        await mutate('/backups/destinations/disposable/run', 'POST', {});
        const disposableAdapter = new LocalBackupAdapter(
          join(root, 'disposable'),
        );
        assertEquals((await disposableAdapter.listCommits()).length, 1);
        await rejected('/backups/destinations/disposable/erase', 'POST', {
          confirmId: 'wrong-id',
        });
        assertEquals((await disposableAdapter.listCommits()).length, 1);
        await mutate('/backups/destinations/disposable/erase', 'POST', {
          confirmId: 'disposable',
        });
        assertEquals((await adapter.listCommits()).length, 2);
        assertEquals(await disposableAdapter.listCommits(), []);
        assertEquals(await disposableAdapter.listObjects(), []);
        const status = await readOnly('/backups/status');
        assert(status.catalog.length >= 2);
        assert(
          status.catalog.every((point: { destinationId: string }) =>
            point.destinationId === 'offsite'
          ),
        );
        assert(topics.every((topic) => topic === 'backups'));
      },
    );

    await t.step(
      'matrix notification channels require a configured server sink',
      async () => {
        const unconfigured = await rejected('/backups/notifications', 'PUT', {
          channels: [{ id: 'matrix', kind: 'matrix', roomId: '!ops:example' }],
        });
        assertEquals(
          unconfigured.message,
          'Matrix notification sink is not configured on this server',
        );

        const matrixRuntime = new AutomatedBackupRuntime({
          store,
          capture,
          notificationSinks: { matrix: () => {} },
        });
        try {
          const matrixHandler = createAdminHttpHandler(http.app, {
            events: listener!.events,
            version: 'test-version',
            backups: matrixRuntime,
          });
          const before = topics.length;
          const response = await matrixHandler(
            new Request(`${base}/api/v1/backups/notifications`, {
              method: 'PUT',
              headers: { Authorization: `Bearer ${token}` },
              body: JSON.stringify({
                channels: [{
                  id: 'matrix',
                  kind: 'matrix',
                  roomId: '!ops:example',
                }],
              }),
            }),
          );
          await responseBody(response, 200, 'configured matrix notification');
          assertEquals(topics.length, before + 1);
          assertEquals(topics.at(-1), 'backups');
        } finally {
          await matrixRuntime.stop();
        }
      },
    );

    await t.step(
      'run body completing after runtime shutdown is rejected without blocking shutdown',
      async () => {
        const bodyRead = Promise.withResolvers<void>();
        const releaseBody = Promise.withResolvers<void>();
        let bodyController!: ReadableStreamDefaultController<Uint8Array>;
        let pulled = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled) return;
            pulled = true;
            bodyController = controller;
            bodyRead.resolve();
            return releaseBody.promise;
          },
        });
        const pending = handler(
          new Request(
            `${base}/api/v1/backups/destinations/disposable/run`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}` },
              body,
            },
          ),
        );
        await bodyRead.promise;
        const before = topics.length;
        const jobsBefore = runtime!.getStatus().jobs.length;
        const cancelling = runtime!.cancelAll();
        await cancelling;
        bodyController.enqueue(encoder.encode('{}'));
        bodyController.close();
        releaseBody.resolve();
        const late = await responseBody(
          await pending,
          503,
          'late run after runtime shutdown',
        );
        assertEquals(late.code, 'unavailable');
        assertEquals(late.message, 'Backup runtime is shutting down');
        assertEquals(topics.length, before);
        assertEquals(runtime!.getStatus().jobs.length, jobsBefore);
      },
    );
  } finally {
    await listener?.close();
    await runtime?.stop();
    setConfigForTests({});
    await http.close();
    await Deno.remove(root, { recursive: true });
  }
});

function localTarget(root: string) {
  return {
    kind: 'local' as const,
    root,
    expectedDev: null,
    sameMachineWarning: false,
  };
}

async function clientRecoveryKit(): Promise<RecoveryKit> {
  const writer = await generateWriterKeyPair();
  return await generateRecoveryKit({
    installationId: 'client-installation',
    role: 'home',
    writerKeyId: writer.keyId,
    writerPublicKeyB64: writer.publicKeyB64,
  });
}

function recoveryKitFromChecklist(
  checklist: RecoveryChecklist,
  identity: string,
): RecoveryKit {
  return { ...checklist, identity };
}

async function login(base: string) {
  const response = await fetch(base + '/api/v1/session', {
    method: 'POST',
    headers: { Origin: base },
    body: JSON.stringify({
      username: 'operator',
      password: PASSWORD,
      use: 'bearer',
    }),
  });
  const body = await response.json();
  assertEquals(response.status, 201, JSON.stringify(body));
  return { token: body.token as string };
}
