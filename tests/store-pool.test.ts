// tests/store-pool.test.ts — LRU eviction with reopen, pinned in-use files
// and idle close. Eviction must never break an active user of a file.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { Turso } from '#engine/store/ffi.ts';
import { Pool } from '#engine/store/pool.ts';
import { enrollment, watchdog } from '#tests/support/ordering.ts';
import { idleTurns } from '#tests/support/pool-turn.ts';

Deno.test('store pool: retirement witness belongs to the first fence until physical unlink', async () => {
  const root = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const pool = new Pool(ffi, root, {
    checkpointlogbytes: 65536,
    maxopenfiles: 2,
    idleseconds: 300,
  });
  const remove = Deno.remove;
  let fail = true;
  try {
    const lease = await pool.acquire('rooms', '!witness:test', {
      create: true,
    });
    const token = lease.incarnation;
    await lease.release();
    assertEquals(
      await pool.retire('rooms', '!witness:test', 'opaque-original'),
      'opaque-original',
    );
    assertEquals(
      await pool.retire('rooms', '!witness:test'),
      'opaque-original',
    );
    assertEquals(
      await pool.retire('rooms', '!witness:test', 'replacement'),
      'opaque-original',
    );
    await assertRejects(
      () => pool.acquire('rooms', '!witness:test', { incarnation: token }),
      Deno.errors.NotFound,
    );
    Deno.remove = (path, options) => {
      if (fail && String(path).startsWith(root + '/rooms/')) {
        fail = false;
        return Promise.reject(new Error('unlink failure'));
      }
      return remove(path, options);
    };
    await assertRejects(
      () => pool.remove('rooms', '!witness:test'),
      Error,
      'unlink failure',
    );
    assertEquals(
      await pool.retire('rooms', '!witness:test'),
      'opaque-original',
    );
    await assertRejects(
      () => pool.acquire('rooms', '!witness:test'),
      Deno.errors.NotFound,
    );
    await pool.remove('rooms', '!witness:test');
    assertEquals(await pool.isRetired('rooms', '!witness:test'), false);
    const replacement = await pool.acquire('rooms', '!witness:test', {
      create: true,
    });
    assert(replacement.incarnation !== token);
    await replacement.release();
    assertEquals(await pool.retire('rooms', '!witness:test', 'fresh'), 'fresh');
    // A generic fence with no witness can never be retroactively authenticated.
    await pool.retire('rooms', '!generic:test');
    assertEquals(await pool.retire('rooms', '!generic:test', 'late'), null);
  } finally {
    Deno.remove = remove;
    await pool.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('store pool: failed admissions publish no incarnation and preserve existing fences', async () => {
  const root = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const pool = new Pool(ffi, root, {
    checkpointlogbytes: 65536,
    maxopenfiles: 1,
    idleseconds: 300,
  });
  // Inspect the retained metadata directly: open-file count alone cannot
  // detect tokens leaked by rejected, attacker-selected room identifiers.
  const tokens = (pool as unknown as { incarnations: Map<string, symbol> })
    .incarnations;
  try {
    for (const kind of ['rooms', 'tenants'] as const) {
      for (let i = 0; i < 20; i++) {
        await assertRejects(
          () => pool.acquire(kind, `!absent${i}:test`),
          Deno.errors.NotFound,
        );
        await assertRejects(() =>
          pool.acquire(kind, `!stale${i}:test`, {
            create: true,
            incarnation: Symbol(),
          }), Deno.errors.NotFound);
      }
    }
    assertEquals(tokens.size, 0, 'failed first admission must retain no token');
    const first = await pool.acquire('rooms', '!kept:test', { create: true });
    const token = first.incarnation;
    await first.release();
    const other = await pool.acquire('rooms', '!other:test', { create: true });
    await other.release();
    assertEquals(pool.size, 1);
    await assertRejects(() =>
      pool.acquire('rooms', '!kept:test', {
        incarnation: Symbol(),
      }), Deno.errors.NotFound);
    const reopened = await pool.acquire('rooms', '!kept:test', {
      incarnation: token,
    });
    assertEquals(
      reopened.incarnation,
      token,
      'eviction and failed admission preserve handles',
    );
    await reopened.release();
    await pool.retire('rooms', '!kept:test');
    await assertRejects(
      () => pool.acquire('rooms', '!kept:test', { incarnation: token }),
      Deno.errors.NotFound,
    );
    await pool.remove('rooms', '!kept:test');
    const replacement = await pool.acquire('rooms', '!kept:test', {
      create: true,
    });
    assert(replacement.incarnation !== token);
    await replacement.release();
    await assertRejects(
      () => pool.acquire('rooms', '!kept:test', { incarnation: token }),
      Deno.errors.NotFound,
    );
  } finally {
    await pool.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('store pool: LRU eviction over 20 room files, reopen preserves rows', async () => {
  const root = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const pool = new Pool(ffi, root, {
    checkpointlogbytes: 65536,
    maxopenfiles: 4,
    idleseconds: 300,
  });
  try {
    for (let room = 0; room < 20; room++) {
      const lease = await pool.acquire('rooms', `!room${room}:test`, {
        create: true,
      });
      await lease.release();
      assert(pool.size <= 4, `pool holds ${pool.size} files over the limit`);
    }
    assertEquals(pool.size, 4);
    // The sixteen least-recently-used files were evicted, not destroyed.
    const reopened = await pool.acquire('rooms', '!room0:test');
    assertEquals(await reopened.db.query('SELECT value FROM id'), [{
      value: '!room0:test',
    }]);
    await reopened.release();
    await pool.close();
    ffi.close();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('store pool: a file in use is never evicted', async () => {
  const root = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const pool = new Pool(ffi, root, {
    checkpointlogbytes: 65536,
    maxopenfiles: 4,
    idleseconds: 300,
  });
  try {
    const pinned = await pool.acquire('rooms', '!pinned:test', {
      create: true,
    });
    let release!: () => void;
    let started!: () => void;
    const blocker = new Promise<void>((resolve) => release = resolve);
    const entered = new Promise<void>((resolve) => started = resolve);
    const held = pinned.db.tx(async (connection) => {
      await connection.query('SELECT value FROM id');
      started();
      await blocker;
    });
    await entered; // the pinned transaction is now in flight
    for (let room = 0; room < 6; room++) {
      const lease = await pool.acquire('rooms', `!other${room}:test`, {
        create: true,
      });
      await lease.release();
    }
    assertEquals(await pinned.db.query('SELECT value FROM id'), [{
      value: '!pinned:test',
    }]);
    assertEquals(pool.size, 4); // pinned + the three newest others
    release();
    await held;
    await pinned.release();
    await pool.close();
    ffi.close();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('store pool: idle close evicts after idleseconds', async () => {
  const root = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const { value: pool, turn: sweep } = await idleTurns(
    () =>
      new Pool(ffi, root, {
        checkpointlogbytes: 65536,
        maxopenfiles: 8,
        idleseconds: 1,
      }),
    (pool) => pool,
  );
  try {
    const first = await pool.acquire('tenants', '@tenant:test', {
      create: true,
    });
    assertEquals(pool.size, 1);
    await first.release();
    await sweep(999);
    assertEquals(
      pool.size,
      1,
      'idle sweep preserves a file before its policy age',
    );
    await sweep(1001);
    assertEquals(pool.size, 0);
    const second = await pool.acquire('tenants', '@tenant:test');
    assert(first !== second, 'idle close must reopen, not recycle');
    assertEquals(await second.db.query('SELECT value FROM id'), [{
      value: '@tenant:test',
    }]);
    await second.release();
    await pool.close();
    ffi.close();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('store pool: a lease protects the gap before a transaction, idle close and concurrent acquire', async () => {
  const root = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const { value: pool, turn: sweep } = await idleTurns(
    () =>
      new Pool(ffi, root, {
        checkpointlogbytes: 65536,
        maxopenfiles: 1,
        idleseconds: 1,
      }),
    (pool) => pool,
  );
  const leases: Awaited<ReturnType<typeof pool.acquire>>[] = [];
  let closing: Promise<void> | undefined;
  const drain = enrollment(
    (pool as unknown as { released: (() => void)[] }).released,
  );
  try {
    leases.push(
      ...await Promise.all(
        Array.from(
          { length: 6 },
          () => pool.acquire('rooms', '!same:test', { create: true }),
        ),
      ),
    );
    assertEquals(pool.size, 1);
    const other = await pool.acquire('rooms', '!other:test', { create: true });
    await other.release();
    await sweep(1001);
    assertEquals(pool.size, 1, 'leased file survives idle sweep');
    for (const lease of leases) {
      assertEquals(await lease.db.query('SELECT value FROM id'), [{
        value: '!same:test',
      }]);
    }
    let closed = false;
    closing = pool.close().then(() => {
      closed = true;
    });
    await watchdog(
      drain.wait,
      'pool shutdown never enrolled the retained lease drain',
    );
    assertEquals(closed, false, 'shutdown waits for outstanding leases');
    for (const lease of leases) await lease.release();
    await closing;
    assertEquals(pool.size, 0);
    await assertRejects(
      async () => await leases[0].db.query('SELECT value FROM id'),
      Error,
      'lease has been released',
    );
  } finally {
    for (const lease of leases) await lease.release();
    await closing;
    drain.restore();
    await pool.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('store pool: acquire without create rejects an absent file', async () => {
  const root = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const pool = new Pool(ffi, root, {
    checkpointlogbytes: 65536,
    maxopenfiles: 4,
    idleseconds: 300,
  });
  try {
    await assertRejects(
      () => pool.acquire('rooms', '!absent:test'),
      Deno.errors.NotFound,
    );
    await pool.close();
    ffi.close();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
