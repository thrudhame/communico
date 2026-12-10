import { assertEquals, assertStrictEquals } from '@std/assert';
import { Db } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import { latch, watchdog } from '#tests/support/ordering.ts';

function observeWait() {
  const controller = new AbortController();
  const signal = controller.signal;
  const entered = latch();
  let parks = 0;
  const add = signal.addEventListener.bind(signal);
  signal.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    add(type, listener, options);
    if (type === 'abort') {
      parks++;
      entered.release();
    }
  };
  return {
    signal,
    abort: (reason: unknown) => controller.abort(reason),
    entered: entered.wait,
    parks: () => parks,
  };
}

type Held = {
  ready: Promise<void>;
  release: () => void;
  task: Promise<void>;
};

async function withSlots(
  test: (fixture: {
    db: Db;
    fill: () => Promise<Held[]>;
    hold: (entered?: () => void, signal?: AbortSignal) => Held;
    onRecycle: (run: () => void | Promise<void>) => void;
  }) => Promise<void>,
) {
  const root = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const db = await Db.open(ffi, `${root}/data.db`, 2 ** 20);
  const holds: { release: () => void; task: Promise<unknown> }[] = [];
  const slots = db as unknown as {
    recycleTransactionConnection(
      handle: number,
      reusable: boolean,
    ): Promise<void>;
  };

  function hold(entered: () => void = () => {}, signal?: AbortSignal) {
    const ready = latch(), release = latch();
    const task = db.tx(async () => {
      entered();
      ready.release();
      await release.wait;
    }, { readOnly: true, signal });
    const held = {
      ready: Promise.race([ready.wait, task]),
      release: release.release,
      task,
    };
    holds.push(held);
    void held.ready.catch(() => {});
    return held;
  }

  async function fill() {
    const all = Array.from({ length: 8 }, () => hold());
    await watchdog(
      Promise.all(all.map((h) => h.ready)),
      'all eight slots usable',
    );
    return all;
  }

  function onRecycle(run: () => void | Promise<void>) {
    const recycle = slots.recycleTransactionConnection;
    slots.recycleTransactionConnection = async function (...args) {
      slots.recycleTransactionConnection = recycle;
      const released = recycle.apply(this, args);
      await run();
      await released;
    };
  }

  try {
    await db.exec('CREATE TABLE test (value INTEGER)');
    await test({ db, fill, hold, onRecycle });
  } finally {
    for (const h of holds) h.release();
    await Promise.allSettled(holds.map((h) => h.task));
    await db.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('store connection slots: arrivals cannot take the oldest waiter slot', async () => {
  await withSlots(async ({ db, fill, hold, onRecycle }) => {
    const [first] = await fill();
    const order: string[] = [];
    function waiter(name: string) {
      const wait = observeWait();
      return { wait, ...hold(() => order.push(name), wait.signal) };
    }
    const a = waiter('A');
    await watchdog(a.wait.entered, 'A queued');
    const b = waiter('B');
    await watchdog(b.wait.entered, 'B queued');
    const arrived = latch();
    const acquire = db as unknown as {
      acquire: (signal?: AbortSignal) => Promise<number>;
    };
    const original = acquire.acquire;
    let c: ReturnType<typeof waiter> | undefined;
    onRecycle(async () => {
      // Enter acquire before the releasing transaction can finish cleanup.
      acquire.acquire = function (signal) {
        acquire.acquire = original;
        const result = original.call(this, signal);
        arrived.release();
        return result;
      };
      c = waiter('C');
      await arrived.wait;
    });
    first.release();
    await watchdog(first.task, 'first holder released');
    const late = c!;
    await watchdog(Promise.race([a.ready, b.ready, late.ready]), 'first grant');
    assertEquals(order, ['A']);
    a.release();
    await watchdog(Promise.race([b.ready, late.ready]), 'second grant');
    assertEquals(order, ['A', 'B']);
    b.release();
    await watchdog(late.ready, 'third grant');
    assertEquals(order, ['A', 'B', 'C']);
  });
});

for (const afterGrant of [false, true]) {
  Deno.test(`store connection slots: abort ${afterGrant ? 'at handoff' : 'while queued'} preserves all eight slots`, async () => {
    await withSlots(async ({ fill, hold, onRecycle }) => {
      const held = await fill();
      const order: string[] = [];
      const cancelled = observeWait(), next = observeWait();
      const reason = new DOMException('test cancellation', 'AbortError');
      const a = hold(() => order.push('A'), cancelled.signal);
      await watchdog(cancelled.entered, 'cancellable waiter queued');
      const b = hold(() => order.push('B'), next.signal);
      await watchdog(next.entered, 'successor queued');
      if (afterGrant) onRecycle(() => cancelled.abort(reason));
      else {
        cancelled.abort(reason);
        assertStrictEquals(
          await watchdog(a.task.catch((e) => e), 'queued abort'),
          reason,
        );
      }
      held[0].release();
      assertStrictEquals(
        await watchdog(a.task.catch((e) => e), 'abort result'),
        reason,
      );
      await watchdog(b.ready, 'successor gets the slot');
      assertEquals(order, ['B']);
      b.release();
      for (const h of held) h.release();
      await Promise.all([...held, b].map((h) => h.task));
      await fill();
    });
  });
}

Deno.test('store connection slots: close rejects queued waiters before holders finish', async () => {
  await withSlots(async ({ db, fill, hold }) => {
    const held = await fill();
    const pending = [observeWait(), observeWait()];
    const waiters = pending.map((w) => hold(undefined, w.signal));
    await watchdog(
      Promise.all(pending.map((w) => w.entered)),
      'both waiters queued',
    );
    const closing = db.close();
    try {
      const results = await watchdog(
        Promise.allSettled(waiters.map((w) => w.task)),
        'close rejects the queue',
      );
      assertEquals(
        results.map((result) =>
          result.status === 'rejected' && result.reason.message
        ),
        [
          'database is closing or closed',
          'database is closing or closed',
        ],
      );
    } finally {
      for (const h of [...held, ...waiters]) h.release();
      await closing;
    }
  });
});

Deno.test('store connection slots: each contender parks once despite unrelated notifications and earlier releases', async () => {
  await withSlots(async ({ db, fill, hold }) => {
    const [first] = await fill();
    const pending = [observeWait(), observeWait(), observeWait()];
    const waiters = pending.map((w) => hold(undefined, w.signal));
    await watchdog(
      Promise.all(pending.map((w) => w.entered)),
      'all contenders queued',
    );
    const snapshot = await db.prepareReadSnapshot();
    await snapshot.release();
    first.release();
    for (const w of waiters) {
      await watchdog(w.ready, 'one grant for each contender');
      w.release();
      await w.task;
    }
    assertEquals(pending.map((w) => w.parks()), [1, 1, 1]);
  });
});
