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
    assertEquals(scope.softwareBudgetExempt, true);
    await unhold.promise;
    assertEquals(scope.softwareBudgetExempt, false);
    throw new Error('startup failed');
  });
  try {
    await entered.promise;
    await scope.dispatch(permit, function siblingRecovery() {
      assertEquals(scope.softwareBudgetExempt, true);
      return Promise.resolve();
    });
    const live = scope.dispatch(undefined, function ordinaryCall() {
      liveEntered = true;
      assertEquals(scope.softwareBudgetExempt, false);
      return Promise.resolve();
    });
    const next = scope.dispatch({ active: true }, function nextRecovery() {
      assertEquals(liveEntered, true);
      assertEquals(scope.softwareBudgetExempt, true);
      return Promise.resolve();
    });
    assertEquals(liveEntered, false);
    permit.active = false;
    unhold.resolve();
    await assertRejects(() => first, Error, 'startup failed');
    await Promise.all([live, next]);
    assertEquals(scope.softwareBudgetExempt, false);
  } finally {
    unhold.resolve();
    await first.catch(() => {});
  }
});

Deno.test('read scratch scope cannot exempt a queued write', async () => {
  const scope = new ScratchCallScope();
  const finish = Promise.withResolvers<void>();
  const read = scope.dispatch('read', async function sortedRead() {
    assertEquals(scope.softwareBudgetExempt, true);
    await finish.promise;
    assertEquals(scope.softwareBudgetExempt, true);
  });
  let wrote = false;
  const write = scope.dispatch(undefined, function ordinaryWrite() {
    assertEquals(scope.softwareBudgetExempt, false);
    wrote = true;
    return Promise.resolve();
  });
  try {
    assertEquals(wrote, false);
  } finally {
    finish.resolve();
    await Promise.all([read, write]);
  }
  assertEquals(wrote, true);
  assertEquals(scope.softwareBudgetExempt, false);
});
