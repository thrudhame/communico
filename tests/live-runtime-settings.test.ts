import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  applyStoreConfigReload,
  livePageLimits,
  resolveOption,
  scheduleDynamicInterval,
  storageBudgetFor,
} from '#engine/dynamic-interval.ts';
import { setConfigForTests } from '#engine/config.ts';
import { type CacheIdentity, MediaCache } from '#engine/media/cache.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { Gate } from '#engine/store/gate.ts';
import { openStore } from '#engine/store/index.ts';
import { Capacity } from '#engine/store/capacity.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { openConfigServer } from '#tests/helpers/config-server.ts';

Deno.test('resolveOption, storageBudgetFor and livePageLimits follow live config', () => {
  assertEquals(resolveOption(42), 42);
  assertEquals(resolveOption(() => 99), 99);
  assertEquals(storageBudgetFor(-1), undefined);
  assertEquals(storageBudgetFor(0), null);
  assertEquals(storageBudgetFor(1024), 1024);

  const limits = livePageLimits();
  try {
    setConfigForTests({
      facade: { batchmaxitems: 17, batchmaxbytes: 2048 },
    });
    assertEquals(limits.maxItems, 17);
    assertEquals(limits.maxBytes, 2048);
    assertEquals({ ...limits }, { maxItems: 17, maxBytes: 2048 });

    setConfigForTests({
      facade: { batchmaxitems: 55, batchmaxbytes: 8192 },
    });
    assertEquals(limits.maxItems, 55);
    assertEquals(limits.maxBytes, 8192);
    assertEquals({ ...limits }, { maxItems: 55, maxBytes: 8192 });
  } finally {
    setConfigForTests({});
  }
});

Deno.test('scheduleDynamicInterval rearms when interval shrinks and stops on close', async () => {
  let intervalMs = 60_000;
  let ticks = 0;
  const fired = Promise.withResolvers<void>();
  const handle = scheduleDynamicInterval(
    () => {
      ticks++;
      if (ticks === 1) fired.resolve();
    },
    () => intervalMs,
  );
  try {
    intervalMs = 5;
    handle.rearm();
    await fired.promise;
    assert(ticks >= 1);
  } finally {
    handle.close();
  }
  const afterClose = ticks;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assertEquals(ticks, afterClose);
});

Deno.test('Gate.setThreshold validates and updates threshold live', () => {
  const gate = new Gate('fake/data.db', 4096, () => Promise.resolve([]));
  assertEquals(gate.threshold, 4096);
  gate.setThreshold(16384);
  assertEquals(gate.threshold, 16384);
  assertThrows(() => gate.setThreshold(0), TypeError);
  assertThrows(() => gate.setThreshold(-1), TypeError);
  assertEquals(gate.threshold, 16384);
});

Deno.test('Capacity.setBudget updates active budget live', async () => {
  const root = await Deno.makeTempDir({ prefix: 'live-capacity-' });
  try {
    const capacity = new Capacity([root], 100_000);
    await capacity.initialize();
    const first = await capacity.status();
    assertEquals(first.filesystems[0].budgetBytes, 100_000);

    capacity.setBudget(250_000);
    const second = await capacity.status();
    assertEquals(second.filesystems[0].budgetBytes, 250_000);

    capacity.setBudget(null);
    const unlimited = await capacity.status();
    assertEquals(unlimited.filesystems[0].budgetBytes, null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('Store.reconfigure updates maxopenfiles, checkpointlogbytes and idleseconds live', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'live-store-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 4,
    idleseconds: 300,
  });
  try {
    for (const id of ['!r1:test', '!r2:test', '!r3:test']) {
      const db = await store.room(id, { create: true });
      await db.query('SELECT 1');
    }
    assertEquals(store.stats().openFiles, 3);

    assertThrows(
      () => store.reconfigure({ maxopenfiles: 0 }),
      TypeError,
    );
    assertThrows(
      () => store.reconfigure({ checkpointlogbytes: 0 }),
      TypeError,
    );
    assertThrows(
      () => store.reconfigure({ idleseconds: 0 }),
      TypeError,
    );

    store.reconfigure({
      checkpointlogbytes: 131072,
      maxopenfiles: 1,
      idleseconds: 60,
    });
    const r3 = await store.room('!r3:test');
    await r3.query('SELECT 1');
    assertEquals(store.stats().openFiles, 1);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('applyStoreConfigReload only reconfigures on live store changes', () => {
  const calls: Array<{
    checkpointlogbytes?: number;
    maxopenfiles?: number;
    idleseconds?: number;
  }> = [];
  const fakeStore = {
    reconfigure(next: {
      checkpointlogbytes?: number;
      maxopenfiles?: number;
      idleseconds?: number;
    }) {
      calls.push(next);
    },
  };
  try {
    setConfigForTests({
      store: { checkpointlogbytes: 131072, maxopenfiles: 16, idleseconds: 120 },
    });
    assertEquals(
      applyStoreConfigReload(fakeStore, {
        ok: false,
        changedLive: ['store.maxopenfiles'],
      }),
      false,
    );
    assertEquals(
      applyStoreConfigReload(fakeStore, {
        ok: true,
        changedLive: ['media.thumbnailworkers'],
      }),
      false,
    );
    assertEquals(calls, []);
    assertEquals(
      applyStoreConfigReload(fakeStore, {
        ok: true,
        changedLive: ['store.maxopenfiles'],
      }),
      true,
    );
    assertEquals(calls, [{
      checkpointlogbytes: 131072,
      maxopenfiles: 16,
      idleseconds: 120,
    }]);
  } finally {
    setConfigForTests({});
  }
});

Deno.test('MediaCache accepts live maxVariants callback', async () => {
  const root = await Deno.makeTempDir({ prefix: 'live-media-variants-' });
  const store = await openStore(
    {
      dir: `${root}/store`,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 4,
      idleseconds: 300,
    },
    { schemas: { server: serverSchema } },
  );
  let limit = 1;
  const cache = new MediaCache(
    await store.server(),
    `${root}/media`,
    () => limit,
  );
  const thumb = (variant: string): CacheIdentity => ({
    origin: 'a.test',
    mediaId: 'm1',
    variant,
    scope: 'thumbnail',
  });
  const fill = (variant: string) =>
    cache.fetch(
      thumb(variant),
      2,
      async (output) => {
        const writer = output.getWriter();
        await writer.write(new Uint8Array([1, 2, 3, 4]));
        await writer.close();
        return { contentType: 'image/png', filename: null, size: 4 };
      },
    );
  try {
    await cache.start();
    await fill('64x64:crop');
    await assertRejects(
      () => fill('128x128:crop'),
      MatrixError,
      'Thumbnail variant limit reached',
    );

    limit = 2;
    const second = await fill('128x128:crop');
    assertEquals(second.variant, '128x128:crop');
  } finally {
    await cache.close();
    await store.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('live server reloads media, store and facade runtime knobs without restart', async () => {
  await using server = await openConfigServer();
  await server.replace(
    `${server.original}
[media]
thumbnailworkers = 4
maxvariants = 12

[store]
checkpointlogbytes = 131072
maxopenfiles = 16
idleseconds = 120

[facade]
pollseconds = 15
reconnectmaxseconds = 45
outbound = "facade"
storagebudgetbytes = 0
replicatecredentials = false
allowstaleauth = false
authmaxstalehours = 12
batchmaxbytes = 524288
batchmaxitems = 250
`,
  );
  const state = await server.reloadUnix();
  assertEquals(state.restartRequired, false);
  assertEquals(state.pendingRestart, []);
});
