import { assertEquals, assertRejects } from '@std/assert';
import { createInboxPump } from './support/roaming-inbox-pump.ts';

Deno.test('inbox review: a wake when the last sweep is exiting has a drain owner', async () => {
  const lastSweep = Promise.withResolvers<void>();
  const deliveries: number[] = [];
  const pump = createInboxPump(() => true, () => {
    deliveries.push(deliveries.length + 1);
    return deliveries.length === 1 ? lastSweep.promise : Promise.resolve();
  });
  pump.wake();
  await Promise.resolve(); // The scheduled owner has started its first drain.
  // Once the first await can return, this wake can land between the check for
  // further work and the old promise-chain cleanup of the owner.
  lastSweep.resolve();
  await lastSweep.promise;
  pump.wake();
  await pump.idle();
  assertEquals(deliveries, [1, 2]);
});

Deno.test('inbox pump never hides a failed link drain', async () => {
  const pump = createInboxPump(
    () => true,
    () => Promise.reject(new Error('drain failed')),
  );
  pump.wake();
  await assertRejects(pump.idle, Error, 'drain failed');
});

Deno.test('inbox pump excludes late wakes during a cut without disabling reconnect', async () => {
  let connected = true, cutting = false, held = false, sweeps = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pump = createInboxPump(() => connected && !held, () => {
    if (cutting) return Promise.reject(new Error('sweep during cut'));
    sweeps++;
    return Promise.resolve();
  });
  const cut = pump.quiesce(async () => {
    cutting = true;
    entered.resolve();
    await release.promise;
    connected = false;
    cutting = false;
  });
  await entered.promise;
  pump.wake(); // A late admission committed while the link is still live.
  release.resolve();
  await cut;
  connected = true;
  held = true;
  pump.wake();
  await pump.idle();
  assertEquals(sweeps, 0);
  held = false;
  pump.wake();
  await pump.idle();
  assertEquals(sweeps, 1);
});
