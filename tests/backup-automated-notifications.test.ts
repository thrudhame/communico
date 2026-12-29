import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import {
  type BackupAlertEvent,
  BackupIncidentTracker,
  dispatchBackupNotification,
  formatBackupAlert,
  type NotificationChannel,
  pingBackupHeartbeat,
  sendTestBackupNotification,
} from '#engine/backup/automated/notifications.ts';

const attemptedAt = '2026-12-28T12:00:00.000Z';
const now = () => new Date(attemptedAt);

function alertEvent(
  overrides: Partial<BackupAlertEvent> = {},
): BackupAlertEvent {
  return {
    id: 'incident-1',
    destinationId: 'offsite',
    kind: 'backup_failed',
    severity: 'critical',
    fingerprint: 'disk-full',
    summary: 'The backup could not be uploaded.',
    remedy: 'Free storage space and retry the backup.',
    occurredAt: '2026-12-28T11:59:00.000Z',
    ...overrides,
  };
}

async function withWatchdog<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        // Prevent a broken transport timeout from hanging the test run.
        timer = setTimeout(
          () => reject(new Error('Notification request did not time out.')),
          1_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

Deno.test(
  'backup incidents deduplicate, re-alert and recover by fingerprint',
  () => {
    const tracker = new BackupIncidentTracker();
    const first = alertEvent();
    assertEquals(tracker.record(first), { emit: true, event: first });
    assertEquals(tracker.record({ ...first }), { emit: false, event: first });
    assertEquals(tracker.openIncidents(), [first]);

    const changed = alertEvent({
      id: 'incident-2',
      fingerprint: 'network-unreachable',
      summary: 'The backup destination is unreachable.',
      remedy: 'Restore destination connectivity and retry the backup.',
    });
    assertEquals(tracker.record(changed), { emit: true, event: changed });
    assertEquals(tracker.openIncidents(), [changed]);

    const stale = alertEvent({
      id: 'stale-1',
      kind: 'stale_protection',
      fingerprint: 'stale-24-hours',
    });
    assertEquals(tracker.record(stale).emit, true);
    assertEquals(tracker.openIncidents(), [changed, stale]);

    const recovery = tracker.resolve(
      changed.destinationId,
      changed.kind,
      '2026-12-28T12:05:00.000Z',
      'A new backup completed successfully.',
    );
    assert(recovery);
    assertEquals(recovery.id, changed.id);
    assertEquals(recovery.kind, changed.kind);
    assertEquals(recovery.severity, 'info');
    assertEquals(recovery.occurredAt, '2026-12-28T12:05:00.000Z');
    assertEquals(recovery.summary, 'A new backup completed successfully.');
    assertEquals(recovery.resolved, true);
    assertEquals(formatBackupAlert(recovery).payload.resolved, true);
    assertStringIncludes(formatBackupAlert(recovery).body, 'Status: resolved');
    assertEquals(tracker.openIncidents(), [stale]);
    assertEquals(
      tracker.resolve(
        changed.destinationId,
        changed.kind,
        attemptedAt,
        'Duplicate recovery.',
      ),
      null,
    );
    assertEquals(tracker.record(first).emit, true);
  },
);

Deno.test(
  'backup alert formatting exposes only operational metadata as ASCII',
  () => {
    const event = alertEvent({
      summary: 'Upload failed \u2014 inspect the destination.',
      remedy: 'Check the destination \u{1f4e6} and retry.',
    }) as BackupAlertEvent & {
      bearerToken: string;
      credentials: string;
      passphrase: string;
      messageContent: string;
    };
    event.bearerToken = 'format-bearer-secret';
    event.credentials = 'format-credentials-secret';
    event.passphrase = 'format-passphrase-secret';
    event.messageContent = 'private Matrix message content';

    const formatted = formatBackupAlert(event);
    assertEquals(formatted.payload, {
      id: event.id,
      destinationId: event.destinationId,
      kind: event.kind,
      severity: event.severity,
      summary: event.summary,
      remedy: event.remedy,
      occurredAt: event.occurredAt,
      resolved: false,
    });
    assertEquals('fingerprint' in formatted.payload, false);
    assert(
      /^[\x20-\x7e\n]*$/.test(formatted.title + '\n' + formatted.body),
    );
    assertStringIncludes(formatted.body, 'Remedy:');
    const serialized = JSON.stringify(formatted);
    for (
      const secret of [
        event.bearerToken,
        event.credentials,
        event.passphrase,
        event.messageContent,
      ]
    ) {
      assertEquals(serialized.includes(secret), false);
    }
  },
);

Deno.test(
  'Admin and Matrix channels receive the same actionable alert',
  async () => {
    const event = alertEvent();
    const adminEvents: BackupAlertEvent[] = [];
    const matrix: {
      roomId: string;
      text: string;
      event: BackupAlertEvent;
    }[] = [];
    const channels: NotificationChannel[] = [
      { id: 'admin-main', kind: 'admin' },
      { id: 'matrix-ops', kind: 'matrix', roomId: '!ops:example.test' },
    ];
    const results = await dispatchBackupNotification(event, channels, {
      admin: (event) => {
        adminEvents.push(event);
      },
      matrix: (roomId, text, event) => {
        matrix.push({ roomId, text, event });
      },
      now,
    });

    assertEquals(results, [
      {
        channelId: 'admin-main',
        kind: 'admin',
        attemptedAt,
        ok: true,
      },
      {
        channelId: 'matrix-ops',
        kind: 'matrix',
        attemptedAt,
        ok: true,
      },
    ]);
    assertEquals(adminEvents, [event]);
    assertEquals(matrix.length, 1);
    assertEquals(matrix[0].roomId, '!ops:example.test');
    assertEquals(matrix[0].event, event);
    assertStringIncludes(matrix[0].text, event.summary);
    assertStringIncludes(matrix[0].text, event.remedy);
  },
);

Deno.test(
  'delivery failures are recorded independently with tokens redacted',
  async () => {
    const webhookToken = 'webhook-bearer-secret';
    const ntfyToken = 'ntfy-bearer-secret';
    const calls: string[] = [];
    const fetcher: typeof fetch = (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('webhook')) {
        return Promise.reject(
          new Error('Rejected Bearer ' + webhookToken + ' \u2014 retry'),
        );
      }
      return Promise.resolve(new Response('busy', { status: 503 }));
    };
    const matrix: string[] = [];
    const results = await dispatchBackupNotification(alertEvent(), [
      { id: 'admin-failure', kind: 'admin' },
      {
        id: 'webhook-failure',
        kind: 'webhook',
        url: 'https://webhook.example.test/alert',
        bearerToken: webhookToken,
      },
      {
        id: 'ntfy-failure',
        kind: 'ntfy',
        url: 'https://ntfy.example.test',
        topic: 'backups',
        bearerToken: ntfyToken,
      },
      {
        id: 'matrix-success',
        kind: 'matrix',
        roomId: '!ops:example.test',
      },
    ], {
      admin: () => {
        throw new Error('Admin failure included ' + ntfyToken);
      },
      matrix: (roomId) => {
        matrix.push(roomId);
      },
      fetch: fetcher,
      now,
    });

    assertEquals(
      results.map((result) => result.ok),
      [false, false, false, true],
    );
    assertEquals(results[0].channelId, 'admin-failure');
    assertEquals(results[1].channelId, 'webhook-failure');
    assertEquals(results[2], {
      channelId: 'ntfy-failure',
      kind: 'ntfy',
      attemptedAt,
      ok: false,
      status: 503,
      error: 'HTTP 503',
    });
    assertEquals(results[3].channelId, 'matrix-success');
    assertEquals(calls.length, 2);
    assertEquals(matrix, ['!ops:example.test']);
    const serialized = JSON.stringify(results);
    assertEquals(serialized.includes(webhookToken), false);
    assertEquals(serialized.includes(ntfyToken), false);
    assertStringIncludes(serialized, '[redacted]');
    assertEquals(
      results.every((result) =>
        result.error === undefined || /^[\x20-\x7e\n]*$/.test(result.error)
      ),
      true,
    );
  },
);

Deno.test(
  'webhook, ntfy and heartbeat refuse non-HTTP URLs before fetch',
  async () => {
    let calls = 0;
    const fetcher: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const results = await dispatchBackupNotification(alertEvent(), [
      { id: 'file', kind: 'webhook', url: 'file:///secret' },
      { id: 'ftp', kind: 'ntfy', url: 'ftp://example.test/backups' },
      { id: 'invalid', kind: 'webhook', url: 'not a URL' },
    ], { fetch: fetcher, now });

    assertEquals(results.map((result) => result.ok), [false, false, false]);
    for (const result of results) {
      assertStringIncludes(result.error!, 'HTTP or HTTPS');
    }
    for (const state of ['start', 'success', 'fail'] as const) {
      const result = await pingBackupHeartbeat(
        { url: 'data:text/plain,heartbeat' },
        state,
        { fetch: fetcher, now },
      );
      assertEquals(result.ok, false);
      assertStringIncludes(result.error!, 'HTTP or HTTPS');
    }
    assertEquals(calls, 0);
  },
);

Deno.test(
  'test notifications are clearly labeled and contain no bearer token',
  async () => {
    const token = 'test-bearer-secret';
    let body = '';
    let authorization: string | null = null;
    const requestSignals: (AbortSignal | null)[] = [];
    const fetcher: typeof fetch = (_input, init) => {
      body = String(init?.body);
      authorization = new Headers(init?.headers).get('authorization');
      requestSignals.push(init?.signal ?? null);
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const sinks = { fetch: fetcher, now, timeoutMs: 80 };
    const results = await sendTestBackupNotification('offsite', [
      {
        id: 'webhook-test',
        kind: 'webhook',
        url: 'https://webhook.example.test/test',
        bearerToken: token,
      },
    ], sinks);

    assertEquals(results, [{
      channelId: 'webhook-test',
      kind: 'webhook',
      attemptedAt,
      ok: true,
      status: 204,
    }]);
    assertEquals(authorization, 'Bearer ' + token);
    assertEquals(requestSignals.length, 1);
    assertEquals(requestSignals[0]?.aborted, false);
    const message = JSON.parse(body);
    assertStringIncludes(message.title, 'TEST');
    assertStringIncludes(message.body, 'TEST');
    assertEquals(message.event.destinationId, 'offsite');
    assertEquals(message.event.severity, 'info');
    assertEquals(body.includes(token), false);
  },
);

Deno.test('heartbeat transport errors redact bearer tokens', async () => {
  const token = 'heartbeat-bearer-secret';
  const result = await pingBackupHeartbeat(
    { url: 'https://heartbeat.example.test/ping', bearerToken: token },
    'fail',
    {
      fetch: () => Promise.reject(new Error('Ping rejected Bearer ' + token)),
      now,
    },
  );
  assertEquals(result, {
    ok: false,
    error: 'Ping rejected Bearer [redacted]',
    attemptedAt,
  });
  assertEquals(JSON.stringify(result).includes(token), false);
});

Deno.test(
  'stalled webhook times out without blocking admin delivery',
  async () => {
    let releaseWebhook!: () => void;
    const stalled = new Promise<void>((resolve) => {
      releaseWebhook = resolve;
    });
    const server = Deno.serve(
      { hostname: '127.0.0.1', port: 0, onListen() {} },
      (request) => {
        const response = () => new Response(null, { status: 204 });
        return new URL(request.url).pathname === '/stall'
          ? stalled.then(response)
          : response();
      },
    );
    try {
      const event = alertEvent();
      const adminEvents: BackupAlertEvent[] = [];
      const base = 'http://127.0.0.1:' + server.addr.port;
      const sinks = {
        admin: (event: BackupAlertEvent) => {
          adminEvents.push(event);
        },
        now,
        timeoutMs: 80,
      };
      const results = await withWatchdog(dispatchBackupNotification(event, [
        { id: 'stalled-webhook', kind: 'webhook', url: base + '/stall' },
        { id: 'admin-after-webhook', kind: 'admin' },
      ], sinks));

      assertEquals(results[1], {
        channelId: 'admin-after-webhook',
        kind: 'admin',
        attemptedAt,
        ok: true,
      });
      assertEquals(adminEvents, [event]);
      assertEquals(results[0].channelId, 'stalled-webhook');
      assertEquals(results[0].ok, false);
      assertEquals(results[0].status, undefined);
      assertStringIncludes(results[0].error!.toLowerCase(), 'timeout');
    } finally {
      releaseWebhook();
      await server.shutdown();
    }
  },
);

Deno.test('heartbeat uses its configured transport timeout', async () => {
  let observedSignal: AbortSignal | undefined;
  const fetcher: typeof fetch = (_input, init) => {
    const signal = init?.signal;
    if (!(signal instanceof AbortSignal)) {
      return Promise.reject(new Error('Missing request abort signal.'));
    }
    observedSignal = signal;
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
    });
  };
  const options = { fetch: fetcher, now, timeoutMs: 80 };
  const result = await withWatchdog(pingBackupHeartbeat(
    { url: 'https://heartbeat.example.test/ping' },
    'success',
    options,
  ));

  assertEquals(result.ok, false);
  assertStringIncludes(result.error!.toLowerCase(), 'timeout');
  assertEquals(observedSignal?.aborted, true);
});

Deno.test('webhook transport errors redact URL credentials', async () => {
  const pathSecret = 'webhook-path-secret';
  const querySecret = 'webhook-query-secret';
  const url = 'https://webhook-user:webhook-password@webhook.example.test/' +
    pathSecret + '?token=' + querySecret;
  const results = await dispatchBackupNotification(alertEvent(), [
    { id: 'secret-webhook', kind: 'webhook', url },
  ], {
    fetch: () => Promise.reject(new Error('Request failed for ' + url)),
    now,
  });

  const error = results[0].error!;
  assertStringIncludes(error, 'https://webhook.example.test/[redacted]');
  for (
    const secret of [
      pathSecret,
      querySecret,
      'webhook-user',
      'webhook-password',
    ]
  ) {
    assertEquals(error.includes(secret), false);
  }
});

Deno.test('heartbeat transport errors redact URL credentials', async () => {
  const uuid = '8fca2a14-9a6e-4f46-a49f-45de3c56b18f';
  const querySecret = 'heartbeat-query-secret';
  const url = 'https://heartbeat-user:heartbeat-password@example.test/' +
    uuid + '?token=' + querySecret;
  const result = await pingBackupHeartbeat({ url }, 'success', {
    fetch: () => Promise.reject(new Error('Ping rejected for ' + url)),
    now,
  });

  const error = result.error!;
  assertStringIncludes(error, 'https://example.test/[redacted]');
  for (
    const secret of [
      uuid,
      querySecret,
      'heartbeat-user',
      'heartbeat-password',
    ]
  ) {
    assertEquals(error.includes(secret), false);
  }
});

Deno.test(
  'loopback webhook, ntfy and heartbeat requests carry safe payloads',
  async () => {
    const seen: {
      method: string;
      path: string;
      authorization: string | null;
      contentType: string | null;
      title: string | null;
      priority: string | null;
      tags: string | null;
      body: string;
    }[] = [];
    const server = Deno.serve(
      { hostname: '127.0.0.1', port: 0, onListen() {} },
      async (request) => {
        const url = new URL(request.url);
        seen.push({
          method: request.method,
          path: url.pathname,
          authorization: request.headers.get('authorization'),
          contentType: request.headers.get('content-type'),
          title: request.headers.get('title'),
          priority: request.headers.get('priority'),
          tags: request.headers.get('tags'),
          body: await request.text(),
        });
        return new Response('received', { status: 200 });
      },
    );
    try {
      const base = 'http://127.0.0.1:' + server.addr.port;
      const event = alertEvent();
      const results = await dispatchBackupNotification(event, [
        {
          id: 'webhook-loopback',
          kind: 'webhook',
          url: base + '/hook',
          bearerToken: 'hook-token',
        },
        {
          id: 'ntfy-loopback',
          kind: 'ntfy',
          url: base + '/ntfy/',
          topic: 'ops-backups',
          bearerToken: 'ntfy-token',
        },
      ], { now });
      assertEquals(results.map((result) => [result.ok, result.status]), [
        [true, 200],
        [true, 200],
      ]);

      const webhook = seen.find((request) => request.path === '/hook');
      assert(webhook);
      assertEquals(webhook.method, 'POST');
      assertEquals(webhook.authorization, 'Bearer hook-token');
      assertEquals(webhook.contentType, 'application/json');
      const message = JSON.parse(webhook.body);
      assertEquals(message.event, formatBackupAlert(event).payload);
      assertStringIncludes(message.body, event.remedy);
      assertEquals(webhook.body.includes('hook-token'), false);

      const ntfy = seen.find((request) => request.path === '/ntfy/ops-backups');
      assert(ntfy);
      assertEquals(ntfy.method, 'POST');
      assertEquals(ntfy.authorization, 'Bearer ntfy-token');
      assertEquals(ntfy.contentType, 'text/plain; charset=utf-8');
      assertEquals(ntfy.title, formatBackupAlert(event).title);
      assertEquals(ntfy.priority, 'high');
      assertEquals(ntfy.tags, 'backup,backup_failed');
      assertStringIncludes(ntfy.body, event.summary);

      for (const state of ['start', 'success', 'fail'] as const) {
        const result = await pingBackupHeartbeat(
          { url: base + '/pulse', bearerToken: 'heartbeat-token' },
          state,
          { now },
        );
        assertEquals(result, { ok: true, status: 200, attemptedAt });
      }
      const heartbeats = seen.filter((request) =>
        request.path.startsWith('/pulse')
      );
      assertEquals(heartbeats.map((request) => request.path), [
        '/pulse/start',
        '/pulse',
        '/pulse/fail',
      ]);
      assertEquals(heartbeats.map((request) => request.method), [
        'GET',
        'GET',
        'GET',
      ]);
      assert(
        heartbeats.every((request) =>
          request.authorization === 'Bearer heartbeat-token'
        ),
      );
    } finally {
      await server.shutdown();
    }
  },
);
