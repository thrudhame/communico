import { assert, assertEquals, assertMatch } from '@std/assert';
import { AdminEventBus } from '#engine/admin/events.ts';
import { setConfigForTests } from '#engine/config.ts';
import { loadAdminAssets } from '#root/api/admin-http/assets.ts';
import { createAdminHttpHandler } from '#root/api/admin-http/index.ts';
import { startAdminHttp } from '#root/api/admin-http/listener.ts';
import { ServerLifetime } from '#root/api/server-lifetime.ts';
import { startHttp } from '#tests/http-app.ts';

const dist = 'web/dist';

function hasBuiltBundle() {
  try {
    return Deno.statSync(`${dist}/manifest.json`).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

// Headless checkouts still run the API-only and manifest tests below.
Deno.test(
  'the enabled Admin HTTP listener serves the built bundle and keeps API authentication',
  {
    ignore: !hasBuiltBundle(),
  },
  async () => {
    const http = await startHttp();
    const lifetime = new ServerLifetime();
    let listener: ReturnType<typeof startAdminHttp> = null;
    try {
      setConfigForTests({ admin: { http: { bind: '127.0.0.1', port: 0 } } });
      listener = startAdminHttp(http.app, lifetime, { version: 'web-test' });
      assert(listener);
      const base = `http://127.0.0.1:${listener.server.addr.port}`;
      const index = await fetch(base + '/');
      assertEquals(index.status, 200);
      assertMatch(index.headers.get('Content-Type') ?? '', /^text\/html/);
      assertEquals(index.headers.get('Cache-Control'), 'no-store');
      assertEquals(index.headers.get('X-Content-Type-Options'), 'nosniff');
      assertEquals(index.headers.get('X-Frame-Options'), 'DENY');
      assertEquals(index.headers.get('Referrer-Policy'), 'no-referrer');
      const csp = index.headers.get('Content-Security-Policy') ?? '';
      for (
        const directive of [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self'",
          "connect-src 'self' ws: wss:",
          "frame-ancestors 'none'",
        ]
      ) assert(csp.includes(directive), directive);
      assert(!csp.includes('unsafe-'));
      const html = await index.text();
      assertEquals(html, await Deno.readTextFile(`${dist}/index.html`));
      const head = await fetch(base + '/', { method: 'HEAD' });
      assertEquals(head.status, 200);
      assertEquals(
        head.headers.get('Content-Length'),
        index.headers.get('Content-Length'),
      );
      assertEquals(head.headers.get('Content-Security-Policy'), csp);
      assertEquals(await head.text(), '');

      const manifest = JSON.parse(
        await Deno.readTextFile(`${dist}/manifest.json`),
      );
      const entry = manifest['index.html'];
      assert(entry?.file.startsWith('_ui/assets/'));
      assert(entry.css?.length > 0);
      assert(html.includes(entry.file));
      for (const path of [entry.file, ...entry.css] as string[]) {
        const url = `${base}/${path}`;
        const asset = await fetch(url);
        assertEquals(asset.status, 200);
        assertEquals(
          asset.headers.get('Cache-Control'),
          'public, max-age=31536000, immutable',
        );
        assertEquals(asset.headers.get('X-Content-Type-Options'), 'nosniff');
        assertMatch(
          asset.headers.get('Content-Type') ?? '',
          path.endsWith('.css') ? /^text\/css/ : /^text\/javascript/,
        );
        const etag = asset.headers.get('ETag') ?? '';
        assertMatch(etag, /^"[a-f0-9]{64}"$/);
        assertEquals(
          await asset.bytes(),
          await Deno.readFile(`${dist}/${path}`),
        );

        const assetHead = await fetch(url, { method: 'HEAD' });
        assertEquals(assetHead.status, 200);
        assertEquals(assetHead.headers.get('ETag'), etag);
        assertEquals(
          assetHead.headers.get('Content-Length'),
          asset.headers.get('Content-Length'),
        );
        assertEquals(await assetHead.text(), '');
        const cached = await fetch(url, {
          headers: { 'If-None-Match': `"stale", W/${etag}` },
        });
        assertEquals(cached.status, 304);
        assertEquals(cached.headers.get('ETag'), etag);
        assertEquals(
          cached.headers.get('Cache-Control'),
          asset.headers.get('Cache-Control'),
        );
        assertEquals(await cached.text(), '');
      }

      for (
        const path of [
          '/_ui/assets/unlisted.js',
          '/_ui/assets/%2e%2e%2fmanifest.json',
          '/_ui/assets/%2e%2e%5cmanifest.json',
        ]
      ) {
        const missing = await fetch(base + path);
        assertEquals(missing.status, 404, path);
        assertEquals((await missing.json()).code, 'not_found');
      }
      const assetOnMatrix = await http.matrix(
        new Request(`http://localhost/${entry.file}`),
      );
      assertEquals(assetOnMatrix.status, 404);
      await assetOnMatrix.body?.cancel();

      const unauthorized = await fetch(base + '/api/v1/status');
      assertEquals(unauthorized.status, 401);
      assertEquals((await unauthorized.json()).code, 'unauthenticated');
      const discovery = await fetch(base + '/api/v1/discovery');
      assertEquals(discovery.status, 200);
      assertEquals((await discovery.json()).product, 'communico');
    } finally {
      await listener?.close();
      setConfigForTests({});
      await http.close();
    }
  },
);

Deno.test('the asset snapshot excludes files that exist but are not in the manifest', async () => {
  const scratch = await Deno.makeTempDir({ prefix: 'admin-ui-manifest-' });
  try {
    await Deno.mkdir(`${scratch}/_ui/assets`, { recursive: true });
    await Deno.writeTextFile(`${scratch}/index.html`, '<main>test</main>');
    await Deno.writeTextFile(
      `${scratch}/manifest.json`,
      JSON.stringify({
        'index.html': { file: '_ui/assets/listed.js' },
      }),
    );
    await Deno.writeTextFile(
      `${scratch}/_ui/assets/listed.js`,
      'const listed = 1;',
    );
    await Deno.writeTextFile(
      `${scratch}/_ui/assets/unlisted.js`,
      'const unlisted = 1;',
    );
    const serve = await loadAdminAssets(scratch);
    assert(serve);
    await Deno.writeTextFile(
      `${scratch}/_ui/assets/listed.js`,
      'const listed = 2;',
    );
    const listed = '/_ui/assets/listed.js',
      unlisted = '/_ui/assets/unlisted.js';
    const response = serve(new Request('http://localhost' + listed), listed);
    assertEquals(await response?.text(), 'const listed = 1;');
    assertEquals(
      serve(new Request('http://localhost' + unlisted), unlisted),
      null,
    );
  } finally {
    await Deno.remove(scratch, { recursive: true });
  }
});

Deno.test('unbuilt and partial install resources return API-only JSON 404', async () => {
  const scratch = await Deno.makeTempDir({ prefix: 'admin-ui-absent-' });
  const http = await startHttp();
  try {
    assertEquals(await loadAdminAssets(`${scratch}/dist`), null);
    await Deno.writeTextFile(`${scratch}/index.html`, 'partial files');
    const assets = loadAdminAssets(scratch);
    assertEquals(await assets, null);
    const handler = createAdminHttpHandler(http.app, {
      events: new AdminEventBus(),
      version: 'web-test',
      assets,
    });
    for (const path of ['/', '/_ui/assets/absent.js']) {
      const result = await handler(new Request('http://localhost' + path));
      assertEquals(result.status, 404);
      assertEquals(await result.json(), {
        code: 'not_found',
        message: 'Unknown admin route',
      });
      const head = await handler(
        new Request('http://localhost' + path, { method: 'HEAD' }),
      );
      assertEquals(head.status, 404);
      assertEquals(await head.text(), '');
    }
  } finally {
    await http.close();
    await Deno.remove(scratch, { recursive: true });
  }
});
