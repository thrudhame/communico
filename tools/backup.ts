import { resolve } from '@std/path';
import { adminRequest, cliArgs, runCli } from '#root/tools/admin-client.ts';

export function command(args: string[]): Promise<void> {
  return runCli(async () => {
    if (args.length !== 1 || args[0] === '' || args[0].startsWith('--')) {
      console.error('usage: deno task backup -- <destination>');
      Deno.exit(2);
    }
    // Resolve relative to the operator, not the running server's working dir.
    console.log(JSON.stringify(
      await adminRequest('backup', {
        destination: resolve(args[0]),
      }),
    ));
  });
}

if (import.meta.main) await command(cliArgs());
