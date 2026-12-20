import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { AdminEventBus } from '#engine/admin/events.ts';
import { AdminLogBuffer, type AdminLogEntry } from '#engine/admin/logs.ts';
import { setConfigForTests } from '#engine/config.ts';
import { publishCachedMedia } from '#engine/server/media.ts';
import { createAdminHttpHandler } from '#root/api/admin-http/index.ts';
import { openConfigServer } from '#tests/helpers/config-server.ts';
import { startHttp } from '#tests/http-app.ts';

const ADMIN = {
  username: 'alice',
  password: 'diagnostics-secret',
  use: 'bearer',
};

async function signIn(base: string, call: typeof fetch) {
  const response = await call(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { Origin: base },
    body: JSON.stringify(ADMIN),
  });
  const body = await response.json();
  assertEquals(response.status, 201, JSON.stringify(body));
  assert(typeof body.token === 'string');
  return body.token;
}

Deno.test('admin log ring retains 1000 notices and reports an overwritten cursor', () => {
  const ring = new AdminLogBuffer();
  assertEquals(ring.page(), { entries: [], nextAfter: 0, droppedBefore: null });
  ring.record('adminListening', 123);
  assertEquals(ring.page(), {
    entries: [{
      seq: 1,
      atMs: 123,
      level: 'info',
      source: 'server',
      message: 'Admin HTTP listener started',
    }],
    nextAfter: 1,
    droppedBefore: null,
  });
  for (let seq = 2; seq <= 1003; seq++) ring.record('configReloaded', seq);
  const first = ring.page(1, 500);
  const second = ring.page(first.nextAfter, 500);
  assertEquals(first.droppedBefore, 4);
  assertEquals(second.droppedBefore, 4);
  assertEquals(
    [...first.entries, ...second.entries].map((entry) => entry.seq),
    Array.from({ length: 1000 }, (_, i) => i + 4),
  );
  assertEquals(second.nextAfter, 1003);
  assertEquals(ring.page(second.nextAfter), {
    entries: [],
    nextAfter: 1003,
    droppedBefore: 4,
  });
});

Deno.test('admin storage reports physical store and media totals, live caps and safe missing paths', async () => {
  const http = await startHttp();
  const events = new AdminEventBus();
  const logs = new AdminLogBuffer();
  const fixtures = await Deno.makeTempDir({ prefix: 'admin-storage-' });
  const media = join(fixtures, 'media');
  const base = 'http://admin.test';
  const users = [`@alice:${http.app.tenant.serverName}`];
  const handler = createAdminHttpHandler(http.app, {
    events,
    logs,
    version: 'test',
  });
  const call: typeof fetch = (input, init) => handler(new Request(input, init));
  const caps = {
    maxbytes: 100,
    remote: { maxbytes: 60 },
    thumbnail: { maxbytes: 40 },
  };

  async function storage(token: string) {
    const response = await call(`${base}/api/v1/storage`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    assert(!JSON.stringify(body).includes(fixtures));
    return body.storage;
  }

  async function putCache(
    scope: 'remote' | 'thumbnail',
    blob: string,
    size?: number,
  ) {
    await publishCachedMedia(http.app.server, {
      cache_key: blob,
      origin: 'remote.example',
      media_id: blob,
      variant: '',
      scope,
      blob,
      size: 1000,
      content_type: 'application/octet-stream',
      filename: null,
      created_ms: 1,
      accessed_ms: 1,
    });
    if (size !== undefined) {
      await Deno.writeFile(join(media, 'cache', blob), new Uint8Array(size));
    }
  }

  const empty = { files: 0, bytes: 0 };
  try {
    setConfigForTests({ admin: { users }, media: { root: media } });
    await http.registerTestUser(ADMIN.username, ADMIN.password);
    const anonymous = await call(`${base}/api/v1/storage`);
    assertEquals(anonymous.status, 401);
    await anonymous.body?.cancel();
    const token = await signIn(base, call);
    assertEquals((await storage(token)).media, {
      local: empty,
      remote: empty,
      thumbnail: empty,
    });
    await Deno.mkdir(join(media, 'local', 'nested'), { recursive: true });
    await Deno.mkdir(join(media, 'cache'));
    await Deno.mkdir(join(media, 'remote'));
    // Exercise the flat production layout and the documented scope subtrees.
    await Deno.writeTextFile(join(media, 'originalMediaId'), '123456');
    await Deno.writeTextFile(join(media, 'local', 'nested', 'file'), '1234');
    await Deno.writeTextFile(join(media, 'remote', 'extra'), '12');
    await putCache('remote', 'remote.blob', 5);
    await putCache('thumbnail', 'thumb.blob', 7);
    await putCache('remote', 'vanished.blob');
    await putCache('remote', 'linked.blob');
    await Deno.symlink(
      join(media, 'originalMediaId'),
      join(media, 'cache', 'linked.blob'),
    );
    await Deno.symlink(
      join(media, 'remote'),
      join(media, 'local', 'linked-directory'),
    );
    await Deno.symlink(join(media, 'remote'), join(media, 'thumbnail'));
    const storeMarker = join(http.app.store.directory, 'usage-marker');
    await Deno.writeFile(storeMarker, new Uint8Array(1024 * 1024));

    setConfigForTests({
      admin: { users },
      media: { root: media, cache: caps },
    });
    const stats = await storage(token);
    assertEquals(stats.media, {
      local: { files: 2, bytes: 10 },
      remote: { files: 2, bytes: 7 },
      thumbnail: { files: 1, bytes: 7 },
    });
    assertEquals(stats.cache, caps);
    assert(stats.store.files >= 3);
    assert(stats.store.bytes > 1024 * 1024);
    const { totalBytes, freeBytes, availableBytes } = stats.filesystem;
    assert(Number.isFinite(totalBytes) && totalBytes > 0);
    assert(
      availableBytes >= 0 && totalBytes >= freeBytes &&
        freeBytes >= availableBytes,
    );

    for (let seq = 2; seq <= 1003; seq++) logs.record('configReloaded', seq);
    const unauthenticated = await call(`${base}/api/v1/logs`);
    assertEquals(unauthenticated.status, 401);
    await unauthenticated.body?.cancel();
    const headers = { Authorization: `Bearer ${token}` };
    const logPage = await call(`${base}/api/v1/logs`, { headers });
    assertEquals(logPage.status, 200);
    const first = await logPage.json();
    assertEquals([
      first.entries.length,
      first.entries[0].seq,
      first.nextAfter,
      first.droppedBefore,
    ], [100, 4, 103, 4]);
    const nextPage = await call(
      `${base}/api/v1/logs?after=${first.nextAfter}&limit=500`,
      { headers },
    );
    const next = await nextPage.json();
    assertEquals(nextPage.status, 200);
    assertEquals([next.entries.length, next.entries[0].seq, next.nextAfter], [
      500,
      104,
      603,
    ]);
    for (
      const query of [
        'after=-1',
        'after=9007199254740993',
        'limit=0',
        'limit=501',
      ]
    ) {
      const bad = await call(`${base}/api/v1/logs?${query}`, { headers });
      assertEquals(bad.status, 400);
      assertEquals((await bad.json()).code, 'invalid_query');
    }
  } finally {
    await events.close();
    setConfigForTests({});
    await http.close();
    await Deno.remove(fixtures, { recursive: true });
  }
});

Deno.test('real admin log captures lifecycle, reload and redacted auth at the HTTP boundary', async () => {
  await using server = await openConfigServer({ admin: true });
  const base = server.admin!;
  const register = `${server.matrix}/_matrix/client/v3/register`;
  const account = {
    username: ADMIN.username,
    password: ADMIN.password,
    inhibit_login: true,
  };
  const challenge = await fetch(register, {
    method: 'POST',
    body: JSON.stringify(account),
  });
  assertEquals(challenge.status, 401);
  const { session } = await challenge.json();
  const success = await fetch(register, {
    method: 'POST',
    body: JSON.stringify({
      ...account,
      auth: { type: 'm.login.dummy', session },
    }),
  });
  assertEquals(success.status, 200, await success.text());

  const primary = await signIn(base, fetch);
  const secondary = await signIn(base, fetch);
  const denied = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: {
      Origin: base,
      Authorization: 'Bearer sentinel-auth-header',
      'User-Agent': 'sentinel-user-agent',
    },
    body: JSON.stringify({
      ...ADMIN,
      password: 'sentinel-bad-password',
      deviceName: 'sentinel-device',
    }),
  });
  assertEquals(denied.status, 401);
  await denied.body?.cancel();
  const logout = await fetch(`${base}/api/v1/session`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${secondary}` },
  });
  assertEquals(logout.status, 204);

  const headers = { Authorization: `Bearer ${primary}` };
  const reload = () =>
    fetch(`${base}/api/v1/config/reload`, { method: 'POST', headers });
  await server.replace(`${server.original}\n[sentinel-invalid-config\n`);
  const invalid = await reload();
  assertEquals(invalid.status, 400);
  await invalid.body?.cancel();
  await server.replace(server.original);
  const valid = await reload();
  assertEquals(valid.status, 200);
  await valid.body?.cancel();

  const response = await fetch(`${base}/api/v1/logs`, { headers });
  assertEquals(response.status, 200);
  const text = await response.text();
  for (
    const secret of [
      primary,
      secondary,
      ADMIN.password,
      'sentinel-',
      server.path,
    ]
  ) assert(!text.includes(secret));
  const { entries, droppedBefore } = JSON.parse(text) as {
    entries: AdminLogEntry[];
    droppedBefore: number | null;
  };
  assertEquals(droppedBefore, null);
  assertEquals(entries.map((entry) => entry.seq), entries.map((_, i) => i + 1));
  const notices = new Set(entries.map((entry) => entry.message));
  for (
    const notice of [
      'Admin HTTP listener started',
      'Home server listeners started',
      'Admin signed in',
      'Admin sign-in rejected',
      'Admin signed out',
      'Configuration reload rejected',
      'Configuration reloaded',
    ]
  ) assert(notices.has(notice as AdminLogEntry['message']), notice);
});
