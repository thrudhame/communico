import { restoreBackup } from '#engine/backup/restore.ts';
import { cliArgs, runCli } from '#root/tools/admin-client.ts';
import type { ObservedPeerAuthority } from '#engine/facade/restore-fence.ts';

function observedPeersOf(raw: unknown): ObservedPeerAuthority[] {
  const validInteger = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (!Array.isArray(raw)) throw new Error('observed peers must be an array');
  return raw.map((peer) => {
    if (
      !peer ||
      (peer.pairing !== undefined &&
        (typeof peer.pairing !== 'string' || !peer.pairing)) ||
      !validInteger(peer.revision) ||
      !validInteger(peer.authorityGeneration) || !Array.isArray(peer.wireRanges)
    ) throw new Error('invalid observed peer authority');
    const wireRanges = peer.wireRanges.map((range: unknown) => {
      if (
        !range || typeof range !== 'object' ||
        !('source' in range) || typeof range.source !== 'string' ||
        !range.source ||
        !('incarnation' in range) || typeof range.incarnation !== 'string' ||
        !range.incarnation ||
        !('firstId' in range) || !validInteger(range.firstId) ||
        !('lastId' in range) || !validInteger(range.lastId) ||
        range.lastId < range.firstId
      ) throw new Error('invalid observed wire range');
      return {
        source: range.source,
        incarnation: range.incarnation,
        firstId: range.firstId,
        lastId: range.lastId,
      };
    });
    return {
      ...(peer.pairing !== undefined && { pairing: peer.pairing }),
      revision: peer.revision,
      authorityGeneration: peer.authorityGeneration,
      wireRanges,
    };
  });
}

export async function parseRestoreArgs(args: string[]): Promise<{
  path: string;
  replace: boolean;
  observedPeers: ObservedPeerAuthority[];
}> {
  let path: string | undefined;
  let replace = false;
  let observations: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--replace' && !replace) {
      replace = true;
    } else if (arg === '--observed-peers' && observations === undefined) {
      observations = args[++index];
      if (!observations || observations.startsWith('--')) {
        throw new Error('missing observed peers file');
      }
    } else if (arg && !arg.startsWith('--') && path === undefined) {
      path = arg;
    } else {
      throw new Error('invalid restore arguments');
    }
  }
  if (!path) throw new Error('missing backup bundle');
  const observedPeers = observations === undefined
    ? []
    : observedPeersOf(JSON.parse(await Deno.readTextFile(observations)));
  return { path, replace, observedPeers };
}

export async function command(
  args: string[],
  restore: typeof restoreBackup = restoreBackup,
): Promise<void> {
  let parsed: Awaited<ReturnType<typeof parseRestoreArgs>>;
  try {
    parsed = await parseRestoreArgs(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(
      'usage: deno task restore -- <bundle> [--replace] [--observed-peers <json-file>]',
    );
    Deno.exitCode = 2;
    return;
  }
  return runCli(async () => {
    const { path, replace, observedPeers } = parsed;
    const result = await restore(path, { replace, observedPeers });
    // The detailed security/RPO inventory remains in the durable report.
    const { report: _report, ...summary } = result;
    console.log(JSON.stringify(summary));
  });
}

if (import.meta.main) await command(cliArgs());
