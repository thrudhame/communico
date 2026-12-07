import { ScratchCallScope } from '#engine/store/scratch-call-scope.ts';
import { assertEquals, assertRejects } from '@std/assert';

Deno.test('scratch callbacks only see the permit of the current native batch', async () => {
  const scope = new ScratchCallScope();
  const permit = { active: true };
  const unhold = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let liveEntered = false;
  const first = scope.dispatch(permit, async function recovery() {
    entered.resolve();
    assertEquals(scope.startupActive, true);
    await unhold.promise;
    assertEquals(scope.startupActive, false);
    throw new Error('startup failed');
  });
  try {
    await entered.promise;
    await scope.dispatch(permit, function siblingRecovery() {
      assertEquals(scope.startupActive, true);
      return Promise.resolve();
    });
    const live = scope.dispatch(undefined, function ordinaryCall() {
      liveEntered = true;
      assertEquals(scope.startupActive, false);
      return Promise.resolve();
    });
    const next = scope.dispatch({ active: true }, function nextRecovery() {
      assertEquals(liveEntered, true);
      assertEquals(scope.startupActive, true);
      return Promise.resolve();
    });
    assertEquals(liveEntered, false);
    permit.active = false;
    unhold.resolve();
    await assertRejects(() => first, Error, 'startup failed');
    await Promise.all([live, next]);
    assertEquals(scope.startupActive, false);
  } finally {
    unhold.resolve();
    await first.catch(() => {});
  }
});
