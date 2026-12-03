import { adminRequest, cliArgs, runCli } from '#root/tools/admin-client.ts';

if (import.meta.main) {
  await runCli(async () => {
    const [action, ...extra] = cliArgs();
    if (extra.length || !['rotate', 'status', 'resume'].includes(action)) {
      throw new Error('usage: deno task facade-tls -- status|rotate|resume');
    }
    console.log(
      JSON.stringify(await adminRequest(`facade/tls/${action}`), null, 2),
    );
  });
}
