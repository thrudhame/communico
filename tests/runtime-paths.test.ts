import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { join } from '@std/path';
import {
  bundledPath,
  defaultNativeLibrary,
  extractNativeLibrary,
  isCompiledBinary,
  preferLocalPath,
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

Deno.test({
  name:
    'compiled runtime falls back from an unreadable cwd while source retains its overrides',
  // Root can traverse mode 000 directories.
  ignore: Deno.uid() === 0,
  async fn() {
    const cwd = await Deno.makeTempDir({ prefix: 'runtime-paths-denied-' });
    try {
      await Deno.chmod(cwd, 0o000);
      for (
        const asset of [
          'defaults/communico.toml',
          'web/dist',
          'api/endpoints/matrix',
        ]
      ) {
        const local = join(cwd, asset);
        assertThrows(() => Deno.lstatSync(local), Deno.errors.PermissionDenied);
        assertEquals(preferLocalPath(cwd, asset, true), bundledPath(asset));
        assertEquals(preferLocalPath(cwd, asset, false), local);
      }
    } finally {
      await Deno.chmod(cwd, 0o700);
      await Deno.remove(cwd);
    }
  },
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
    assertEquals(stat.uid, Deno.uid());
    assertEquals(stat.mode! & 0o777, 0o700);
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

Deno.test('native extraction requires a private cache directory owned by the runtime user', async () => {
  const cwd = await Deno.makeTempDir({ prefix: 'native-cache-access-' });
  try {
    const store = join(cwd, 'store');
    const cache = join(cwd, '.communico-native');
    const bytes = new TextEncoder().encode('native fixture');
    await Deno.mkdir(cache, { mode: 0o700 });
    for (const mode of [0o770, 0o707]) {
      await Deno.chmod(cache, mode);
      await assertRejects(
        () => extractNativeLibrary(bytes, store),
        Error,
        'Native library cache must be a private directory',
      );
    }
    await Deno.chmod(cache, 0o700);
    const path = await extractNativeLibrary(bytes, store);
    assertEquals(await Deno.readFile(path), bytes);
    assertEquals((await Deno.lstat(cache)).mode! & 0o777, 0o700);

    const other = join(cwd, 'other-cache');
    await Deno.rename(cache, other);
    await Deno.symlink(other, cache);
    await assertRejects(
      () => extractNativeLibrary(bytes, store),
      Error,
      'Native library cache must be a private directory',
    );
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test('native extraction refuses a cache parent replaceable by other users', async () => {
  const cwd = await Deno.makeTempDir({ prefix: 'native-cache-parent-' });
  try {
    const parent = join(cwd, 'shared');
    await Deno.mkdir(parent);
    await Deno.chmod(parent, 0o777);
    const bytes = new TextEncoder().encode('native fixture');
    const store = join(parent, 'store');
    await assertRejects(
      () => extractNativeLibrary(bytes, store),
      Error,
      'Native library cache ancestor is not protected',
    );
    await Deno.chmod(parent, 0o1777);
    const path = await extractNativeLibrary(bytes, store);
    assertEquals(await Deno.readFile(path), bytes);
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test('native extraction replaces unsafe cached files before returning the path', async () => {
  const cwd = await Deno.makeTempDir({ prefix: 'native-cache-file-' });
  try {
    const store = join(cwd, 'store');
    const bytes = new TextEncoder().encode('native fixture');
    const path = await extractNativeLibrary(bytes, store);
    const original = await Deno.lstat(path);
    assertEquals(await extractNativeLibrary(bytes, store), path);
    assertEquals((await Deno.lstat(path)).ino, original.ino);

    await Deno.chmod(path, 0o770);
    assertEquals(await extractNativeLibrary(bytes, store), path);
    const privateFile = await Deno.lstat(path);
    assertEquals(privateFile.mode! & 0o777, 0o700);
    assertEquals(await Deno.readFile(path), bytes);

    const target = join(cwd, 'link-target.so');
    await Deno.rename(path, target);
    await Deno.symlink(target, path);
    assertEquals(await extractNativeLibrary(bytes, store), path);
    assert(!(await Deno.lstat(path)).isSymlink);
    assertEquals(await Deno.readFile(path), bytes);
    assertEquals(await Deno.readFile(target), bytes);
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});
