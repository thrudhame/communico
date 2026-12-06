// tests/store-build.test.ts — the store refuses a library whose stated build
// differs from the qualified pin and patch set; the product library passes.
import { assert, assertEquals, assertThrows } from '@std/assert';
import {
  type BuildInfo,
  checkBuildInfo,
  EXPECTED_BUILD,
} from '#engine/store/build.ts';
import { openStore } from '#engine/store/index.ts';
import { Turso } from '#engine/store/ffi.ts';
import { ownershipPath } from '#engine/store/ownership.ts';

function info(overrides: Partial<BuildInfo> = {}): BuildInfo {
  return {
    turso_version: '0.8.3',
    turso_rev: EXPECTED_BUILD.tursoRev,
    patches: [...EXPECTED_BUILD.patches],
    default_features: false,
    features: ['fts'],
    ...overrides,
  };
}

Deno.test('store build: a mismatching rev or patch set is refused', () => {
  checkBuildInfo(info()); // the qualified build passes
  assertThrows(
    () => checkBuildInfo(info({ turso_rev: '0'.repeat(40) })),
    Error,
    'native library build mismatch',
  );
  assertThrows(
    () => checkBuildInfo(info({ patches: [] })),
    Error,
    'patches',
  );
  assertThrows(
    () =>
      checkBuildInfo(
        info({ patches: ['deadbeef'.repeat(8)] }),
      ),
    Error,
    'patches',
  );
});

Deno.test('store build: reversing the qualified patch order is refused', () => {
  const reversed = [...EXPECTED_BUILD.patches].reverse();
  assert(reversed.length > 1, 'expected a dependent patch series');
  assertThrows(
    () => checkBuildInfo(info({ patches: reversed })),
    Error,
    'patches',
  );
});

Deno.test('store build: a library without the scratch patch is refused', () => {
  assertThrows(
    () =>
      checkBuildInfo(info({
        patches: [
          'b43a81770cea76ced953309175aef06027d65cde27b2e09aeff48d352fb2012d',
          'e3687866abd87551b2d24e93d9a9aade673c6e6cadc37819ca4c7929a58b75ed',
          '7de50a6ea3a78b16eab33862f098372597b984503e3b1d80ace8a3e2a6200fb8',
        ],
      })),
    Error,
    'patches',
  );
});

Deno.test('store build: shipped native library attests the ordered space patch series', async () => {
  const ffi = new Turso('./.native/libturso_ffi.so');
  try {
    const build = await ffi.buildInfo();
    assertEquals(build.patches, [...EXPECTED_BUILD.patches]);
    checkBuildInfo(build);
  } finally {
    ffi.close();
  }
});

Deno.test('store build: openStore accepts the built library', async () => {
  const dir = await Deno.makeTempDir();
  try {
    const store = await openStore({
      dir,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 4,
      idleseconds: 60,
    });
    await store.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store build: checkpoint filesystem probe uses the native ABI', async () => {
  const parent = await Deno.realPath(await Deno.makeTempDir());
  const dir = parent + '/store';
  await Deno.mkdir(dir);
  const ffi = new Turso('./.native/libturso_ffi.so');
  const owner = await ffi.lockStore(await ownershipPath(dir), dir);
  try {
    const plan = await ffi.checkpointFilesystem(owner);
    if ('plan' in plan) {
      assert(plan.bytes > 0);
      assertEquals(await Array.fromAsync(Deno.readDir(dir)), []);
      const probe = await ffi.checkpointFilesystem(owner, plan.plan);
      assert('allocationUnit' in probe, JSON.stringify(probe));
      assert(probe.allocationUnit > 0 && probe.allocationUnit <= plan.bytes);
      assertEquals(typeof probe.inPlace, 'boolean');
    } else {
      assert('unavailable' in plan, JSON.stringify(plan));
      assert(plan.unavailable.length > 0);
    }
    assertEquals(await Array.fromAsync(Deno.readDir(dir)), []);
  } finally {
    await ffi.unlockStore(owner);
    ffi.close();
    await Deno.remove(parent, { recursive: true });
  }
});
