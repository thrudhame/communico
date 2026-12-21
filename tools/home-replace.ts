import { resolve } from '@std/path';
import { adminRequest, cliArgs, runCli } from './admin-client.ts';

async function replaceFencedFacade(args: string[]) {
  const [retired, archive, node, url, facadePin, expiry, output, fenced] = args;
  const expires = Number(expiry);
  if (
    args.length !== 8 ||
    args.slice(0, 7).some((arg) => !arg || arg.startsWith('--')) ||
    !/^\d+$/.test(expiry) || !Number.isSafeInteger(expires) ||
    expires <= Date.now() ||
    fenced !== '--fenced'
  ) {
    console.error(
      'usage: ./communico home replace <old-pairing> <bundle> <node> <url> <facade-pin> <expires-ms> <pairfile> --fenced',
    );
    Deno.exitCode = 2;
    return;
  }
  console.log(JSON.stringify(
    await adminRequest('facade/replace', {
      retired,
      archive: resolve(archive),
      node,
      url,
      facadePin,
      expires,
      bundlefile: resolve(output),
      fenced: true,
    }),
  ));
}

export function command(args: string[]): Promise<void> {
  return runCli(() => replaceFencedFacade(args));
}

if (import.meta.main) await command(cliArgs());
