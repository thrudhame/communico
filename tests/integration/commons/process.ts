// Lab-only process ownership. GNU timeout owns escalation and the entire group.
import { fromFileUrl } from '@std/path';

async function pump(stream: ReadableStream<Uint8Array>, path: string) {
  let remaining = 64 * 1024;
  const file = await Deno.open(path, {
    write: true,
    create: true,
    truncate: true,
  });
  try {
    for await (const bytes of stream) {
      const part = bytes.slice(0, remaining);
      remaining -= part.length;
      let offset = 0;
      while (offset < part.length) {
        offset += await file.write(part.subarray(offset));
      }
    }
  } finally {
    file.close();
  }
}

export function startTimedProcess(
  command: string,
  args: string[],
  logs: string,
) {
  const child = new Deno.Command('timeout', {
    args: [
      '--kill-after=5s',
      '180',
      'python3',
      fromFileUrl(new URL('./process-guard.py', import.meta.url)),
      command,
      ...args,
    ],
    stdout: 'piped',
    stderr: 'piped',
    stdin: 'null',
  }).spawn();
  const pumps = Promise.all([
    pump(child.stdout, logs + '.stdout'),
    pump(child.stderr, logs + '.stderr'),
  ]);
  let stopping: Promise<Deno.CommandStatus> | undefined;
  async function stopGroup() {
    try {
      child.kill('SIGTERM');
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    const status = await child.status;
    await pumps;
    return status;
  }
  function stop() {
    stopping ??= stopGroup();
    return stopping;
  }
  return { pid: child.pid, status: child.status, stop };
}
