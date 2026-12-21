import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import {
  bundledPath,
  defaultNativeLibrary,
  extractNativeLibrary,
  isCompiledBinary,
  resolveAdminDistPath,
  resolveDefaultsPath,
  resolveMatrixRoutesPath,
  resolveNativeLibrary,
} from '#engine/runtime-paths.ts';

Deno.test('source runtime keeps local defaults and resolves bundled routes', async () => {
  const cwd = await Deno.makeTempDir({ prefix: 'runtime-paths-' });
  try {
    assert(!isCompiledBinary());
    assertEquals(
      resolveDefaultsPath(cwd),
      bundledPath('defaults/communico.toml'),
    );
    assertEquals(
      resolveMatrixRoutesPath(cwd),
      bundledPath('api/endpoints/matrix'),
    );
    assertEquals(resolveAdminDistPath(cwd), join(cwd, 'web/dist'));

    const defaults = join(cwd, 'defaults/communico.toml');
    await Deno.mkdir(join(cwd, 'defaults'));
    await Deno.writeTextFile(defaults, '[server]\nname="override.example"\n');
    assertEquals(resolveDefaultsPath(cwd), defaults);
    const routes = join(cwd, 'api/endpoints/matrix');
    await Deno.mkdir(routes, { recursive: true });
    assertEquals(resolveMatrixRoutesPath(cwd), routes);
    assertEquals(
      await resolveNativeLibrary(defaultNativeLibrary, join(cwd, 'store')),
      defaultNativeLibrary,
    );
    const explicit = join(cwd, 'missing.so');
    assertEquals(
      await resolveNativeLibrary(explicit, join(cwd, 'store')),
      explicit,
    );
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test('native extraction publishes one complete hash-named library outside the store', async () => {
  const cwd = await Deno.makeTempDir({ prefix: 'extract-native-' });
  try {
    const store = join(cwd, 'store');
    const bytes = new TextEncoder().encode('native fixture');
    const expected = join(
      cwd,
      '.communico-native',
      `libturso_ffi-${
        new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex()
          .slice(0, 16)
      }.so`,
    );
    const paths = await Promise.all([
      extractNativeLibrary(bytes, store),
      extractNativeLibrary(bytes, store),
    ]);
    assertEquals(paths, [expected, expected]);
    assertEquals(await Deno.readFile(expected), bytes);
    const stat = await Deno.lstat(expected);
    assert(stat.isFile);
    assertEquals(stat.mode! & 0o777, 0o755);
    assertEquals(
      [...Deno.readDirSync(join(cwd, '.communico-native'))].length,
      1,
    );
    await assertRejects(() => Deno.stat(store), Deno.errors.NotFound);

    const newer = new TextEncoder().encode('new native fixture');
    const next = await extractNativeLibrary(newer, store);
    assert(next !== expected);
    assertEquals(await Deno.readFile(next), newer);
    assertEquals(await Deno.readFile(expected), bytes);

    await Deno.writeFile(expected, new Uint8Array(bytes.length));
    assertEquals(await extractNativeLibrary(bytes, store), expected);
    assertEquals(await Deno.readFile(expected), bytes);
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});
