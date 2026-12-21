// tools/config.ts — print the merged config as JSON (default) or shell
// exports (`--shell`). The one way non-Deno consumers read config.
import { config, formatShellExports } from '#engine/config.ts';

export function command(args: string[]): void {
  if (args.includes('--shell')) {
    Deno.stdout.writeSync(
      new TextEncoder().encode(formatShellExports(config())),
    );
  } else {
    console.log(JSON.stringify(config(), null, 2));
  }
}

if (import.meta.main) command(Deno.args);
