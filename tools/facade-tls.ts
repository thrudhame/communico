import { adminRequest, cliArgs, runCli } from '#root/tools/admin-client.ts';

export function command(args: string[]): Promise<void> {
  return runCli(async () => {
    const [action, ...extra] = args;
    if (extra.length || !['rotate', 'status', 'resume'].includes(action)) {
      throw new Error('usage: deno task facade-tls -- status|rotate|resume');
    }
    console.log(
      JSON.stringify(await adminRequest(`facade/tls/${action}`), null, 2),
    );
  });
}

if (import.meta.main) await command(cliArgs());
