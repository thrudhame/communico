import { assertEquals, assertRejects } from '@std/assert';
import { reconcileMediaCopies } from '#engine/facade/media-replay.ts';

Deno.test('media copy: an ordinary manifest refusal does not stall retained copy', async function ordinaryManifestRefusal() {
  const refusal = new Error('media manifest exceeds link page budget');
  const calls: string[] = [];
  await reconcileMediaCopies(
    function copyOrdinary() {
      calls.push('ordinary');
      return Promise.reject(refusal);
    },
    function copyRetained() {
      calls.push('retained');
      return Promise.resolve();
    },
    function report(error) {
      assertEquals(error, refusal);
      calls.push('report');
    },
  ).catch(function observeFailure(error) {
    assertEquals(error, refusal);
    calls.push('ordinary rejected');
  });
  assertEquals(calls, ['ordinary', 'report', 'retained']);
});

Deno.test('media copy: cancellation stops both passes without reporting a refusal', async function cancelledOrdinaryCopy() {
  const controller = new AbortController();
  const calls: string[] = [];
  await assertRejects(
    function cancelCopy() {
      return reconcileMediaCopies(
        function copyOrdinary() {
          calls.push('ordinary');
          controller.abort();
          return Promise.reject(controller.signal.reason);
        },
        function copyRetained() {
          calls.push('retained');
          return Promise.resolve();
        },
        function report() {
          calls.push('report');
        },
        controller.signal,
      );
    },
    DOMException,
  );
  assertEquals(calls, ['ordinary']);
});
