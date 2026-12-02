import { adminRequest, runCli } from '#root/tools/admin-client.ts';

if (import.meta.main) {
  await runCli(async () => {
    const [action, ...extra] = Deno.args;
    if (extra.length || (action !== 'rotate' && action !== 'status')) {
      throw new Error('usage: deno task facade-tls -- status|rotate');
    }
    console.log(
      JSON.stringify(await adminRequest(`facade/tls/${action}`), null, 2),
    );
  });
}
