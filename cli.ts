import metadata from './deno.json' with { type: 'json' };
import { cliArgs } from './tools/admin-client.ts';

const tools = new Map<
  string,
  () => Promise<{
    command: (args: string[]) => void | Promise<void>;
  }>
>([
  ['config', () => import('./tools/config.ts')],
  ['backup', () => import('./tools/backup.ts')],
  ['backup-recover', () => import('./tools/backup-recover.ts')],
  ['restore', () => import('./tools/restore.ts')],
  ['facade-restore', () => import('./tools/facade-restore.ts')],
  ['rooms', () => import('./tools/rooms.ts')],
  ['federation-peer', () => import('./tools/federation-peer.ts')],
  ['federation-block', () => import('./tools/federation-block.ts')],
  ['federation-key', () => import('./tools/federation-key.ts')],
  ['federation-outbox', () => import('./tools/federation-outbox.ts')],
  ['federation-cert', () => import('./tools/federation-cert.ts')],
  ['facade-tls', () => import('./tools/facade-tls.ts')],
  ['home-replace', () => import('./tools/home-replace.ts')],
]);

async function run(args: string[]): Promise<void> {
  const [name, ...operands] = args;
  switch (name) {
    case undefined:
    case 'serve':
      await import('./main.ts');
      return;
    case '--version':
    case '-V':
      console.log(`communico ${metadata.version}`);
      return;
    case '--help':
    case '-h':
      console.log(`Usage: communico [command] [arguments]

  serve            Start the server (default)
  config           Print effective configuration [--shell]
  backup           Back up a running server
  backup-recover   Inspect, practice or replace from an automated backup
  restore          Restore a backup offline
  facade-restore   Restore a fenced Facade offline
  rooms            List, purge or drop rooms
  federation-peer  Manage federation peers and pending requests
  federation-block Manage federation blocks
  federation-key   Review federation keys and key changes
  federation-outbox Review, retry or prune federation delivery
  federation-cert  Write a self-signed federation certificate
  facade-tls       Inspect or manage Facade TLS
  home-replace     Stage a replacement for a fenced Facade
  -h, --help       Show usage
  -V, --version    Show version`);
      return;
  }
  const load = tools.get(name);
  if (load) {
    const { command } = await load();
    await command(cliArgs(operands));
  } else {
    console.error(`Unknown command: ${name}. See communico --help.`);
    Deno.exitCode = 2;
  }
}

if (import.meta.main) await run(Deno.args);
