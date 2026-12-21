import { loadedConfig } from '#engine/config.ts';
import { prepareFacadeLogRestore } from '#engine/backup/facade-archive.ts';
import { cliArgs, runCli } from '#root/tools/admin-client.ts';
import { join } from '@std/path';

async function prepareFencedFacade(args: string[]) {
  const [bundle, fenced] = args;
  if (
    args.length !== 2 || !bundle || bundle.startsWith('--') ||
    fenced !== '--fenced'
  ) {
    console.error('usage: ./communico facade restore <bundle> --fenced');
    Deno.exitCode = 2;
    return;
  }
  const settings = loadedConfig();
  if (
    settings.config.server.role !== 'facade' ||
    settings.config.facade.phase !== 'f2'
  ) {
    throw new Error('facade restore requires an F2 facade configuration');
  }
  const { path, media, report } = await prepareFacadeLogRestore(
    bundle,
    settings,
  );
  console.log(JSON.stringify({
    path,
    media,
    reportPath: join(path, 'restore-reports', report.id + '.json'),
    archive: report.facadeLog?.archiveDigest,
  }));
}

export function command(args: string[]): Promise<void> {
  return runCli(() => prepareFencedFacade(args));
}

if (import.meta.main) await command(cliArgs());
