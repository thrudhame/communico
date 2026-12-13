import { assertEquals } from '@std/assert';
import { localMatrixDrain } from '#root/api/facade.ts';

Deno.test('restore seal: admitted Matrix work drains before replica startup', async function drainLocalMatrix() {
  let sealed = false;
  const order: string[] = [];
  const admitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const request = new Request('http://localhost/_matrix/client/v3/sync');
  const info = {} as Deno.ServeHandlerInfo<Deno.NetAddr>;
  const local = localMatrixDrain(
    function readSeal() {
      return Promise.resolve(sealed);
    },
    async function localRequest() {
      order.push('admitted');
      admitted.resolve();
      await release.promise;
      order.push('finished');
      return Response.json({ local: true });
    },
  );
  const first = local.handle(request, info);
  await admitted.promise;
  sealed = true;
  // A public request can arrive after the durable completion and before
  // composition has even been scheduled.
  const afterSeal = await local.handle(request, info);
  assertEquals(afterSeal.status, 503);
  assertEquals((await afterSeal.json()).errcode, 'M_UNAVAILABLE');
  const switching = local.drain().then(function mountReplica() {
    order.push('replica');
  });
  const duringDrain = await local.handle(request, info);
  assertEquals(duringDrain.status, 503);
  await duringDrain.body?.cancel();
  assertEquals(order, ['admitted']);
  release.resolve();
  assertEquals(await (await first).json(), { local: true });
  await switching;
  assertEquals(order, ['admitted', 'finished', 'replica']);
  const oldHandler = await local.handle(request, info);
  assertEquals(oldHandler.status, 503);
  await oldHandler.body?.cancel();
});
