import { assert, assertEquals } from '@std/assert';
import { AdminHttpError } from '#engine/admin/errors.ts';
import { AdminEventBus } from '#engine/admin/events.ts';
import { createAdminSession } from '#engine/admin/sessions.ts';
import { AdminWarnings } from '#engine/admin/warnings.ts';
import { config, setConfigForTests } from '#engine/config.ts';
import { createAdminHttpHandler } from '#root/api/admin-http/index.ts';
import { startHttp } from '#tests/http-app.ts';
import { latch, watchdog } from '#tests/support/ordering.ts';

Deno.test('admin reads serialize touches by session across handles', () =>
  contend('read'));

Deno.test('admin session DELETE wins over held and queued reads', () =>
  contend('revoke'));

Deno.test('admin removal denies both held and queued warnings reads', () =>
  contend('remove'));

Deno.test('a rejected admin touch releases queued and later reads', () =>
  contend('fail'));

async function contend(action: 'read' | 'revoke' | 'remove' | 'fail') {
  const http = await startHttp();
  const { app } = http;
  const events = new AdminEventBus();
  const entered = latch();
  const release = latch();
  const lookedUp = latch();
  const pending: Promise<Response>[] = [];
  try {
    const userId = `@alice:${app.tenant.serverName}`;
    await http.registerTestUser('alice', 'alice-secret');
    setConfigForTests({ admin: { users: [userId] } });
    const issue = function issue(deviceName: string) {
      return createAdminSession(app.server, { userId, localpart: 'alice' }, {
        deviceName,
        userAgent: '',
        nowMs: 100,
      }, config());
    };
    const held = await issue('held');
    const other = await issue('other');
    const warnings = new AdminWarnings(app.server, config());
    const expected = await warnings.list(userId);
    const before = app.store.stats().server.conflicts;
    const turns: number[] = [];
    let active = 0;
    let peak = 0;
    let profiles = 0;

    // A fresh handle per request, with the same path. Leave query/execute
    // delegated directly so neither lookup nor revocation takes the latch.
    const read = function read(now: number, path = 'warnings') {
      const server: typeof app.server = {
        ...app.server,
        async tx(fn, options) {
          turns.push(now);
          peak = Math.max(peak, ++active);
          try {
            if (turns.length === 1) {
              entered.release();
              await release.wait;
              if (action === 'fail') {
                throw new AdminHttpError(503, 'test_failure', 'Rejected touch');
              }
            }
            return await app.server.tx(fn, options);
          } finally {
            active--;
          }
        },
      };
      const tenant: typeof app.tenant = {
        ...app.tenant,
        async tx(fn, options) {
          const result = await app.tenant.tx(fn, options);
          if (++profiles === (action === 'read' ? 3 : 2)) lookedUp.release();
          return result;
        },
      };
      return call({ ...app, server, tenant }, held.token, now, path);
    };

    const call = function call(
      target: typeof app,
      token: string,
      now: number,
      path: string,
      method = 'GET',
    ) {
      const handler = createAdminHttpHandler(target, {
        events,
        warnings,
        version: 'test',
        now: () => now,
      });
      const request = new Request(`https://admin.example/api/v1/${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
      });
      const response = handler(request);
      pending.push(response);
      return response;
    };

    const stored = function stored(id: string) {
      return app.server.query(
        'SELECT last_used_at_ms FROM admin_sessions WHERE id=?',
        [id],
      );
    };

    const first = read(400);
    await watchdog(entered.wait, 'first touch reaches the server transaction');
    const queued = read(200);
    const earlier = action === 'read' ? read(300, 'session') : undefined;
    await watchdog(lookedUp.wait, 'all profiles load while the touch is held');
    // Let the lookup continuations run without requiring a second writer.
    const independent = await watchdog(
      call(app, other.token, 150, 'session'),
      'another session of the same user progresses',
    );
    assertEquals(independent.status, 200);
    assertEquals((await independent.json()).session.lastUsedAtMs, 150);
    assertEquals(await stored(other.session.id), [{ last_used_at_ms: 150 }]);
    assertEquals(peak, 1, 'same-session transactions overlapped');

    if (action === 'revoke') {
      const response = await watchdog(
        call(app, other.token, 160, `sessions/${held.session.id}`, 'DELETE'),
        'revocation does not wait for a touch',
      );
      assertEquals(response.status, 204);
      assertEquals(await stored(held.session.id), []);
    } else if (action === 'remove') {
      setConfigForTests({ admin: { users: [] } });
    }
    release.release();
    const [head, next, session] = await watchdog(
      Promise.all([first, queued, earlier]),
      'held and queued requests drain',
    );
    assertEquals(peak, 1);
    if (action === 'revoke' || action === 'remove') {
      assertEquals([head.status, next.status], [401, 401]);
      assertEquals(await stored(held.session.id), []);
      return;
    }
    assertEquals(next.status, 200);
    assertEquals(await next.json(), { warnings: expected });
    if (action === 'fail') {
      assertEquals(head.status, 503);
      assertEquals((await head.json()).code, 'test_failure');
      assertEquals(await stored(held.session.id), [{ last_used_at_ms: 200 }]);
      const fresh = await watchdog(read(300, 'session'), 'post-failure touch');
      assertEquals(fresh.status, 200);
      assertEquals((await fresh.json()).session.lastUsedAtMs, 300);
    } else {
      assertEquals(head.status, 200);
      assertEquals(await head.json(), { warnings: expected });
      assert(session);
      assertEquals(session.status, 200);
      assertEquals((await session.json()).session.lastUsedAtMs, 400);
      assertEquals(await stored(held.session.id), [{ last_used_at_ms: 400 }]);
      const after = app.store.stats().server.conflicts;
      assertEquals(after.conflicts - before.conflicts, 0);
      assertEquals(after.retries - before.retries, 0);
      assertEquals(after.exhausted - before.exhausted, 0);
    }
    assertEquals(turns.toSorted((a, b) => a - b), [200, 300, 400]);
  } finally {
    entered.release();
    lookedUp.release();
    release.release();
    await Promise.allSettled(pending);
    await events.close();
    setConfigForTests({});
    await http.close();
  }
}
