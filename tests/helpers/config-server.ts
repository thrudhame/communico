import { assert } from '@std/assert';
import metadata from '#root/deno.json' with { type: 'json' };
import { DiagnosticCommand } from './child-diagnostics.ts';
import { bounded, pause } from './server-process.ts';

export const configTestName = 'reload.test';

export async function openConfigServer(options: {
  env?: Record<string, string>;
  admin?: boolean;
  symlink?: boolean;
} = {}) {
  const dir = await Deno.makeTempDir({ prefix: 'cfg-' });
  const socket = `${dir}/admin.sock`;
  const path = `${dir}/communico.toml`;
  const watched = options.symlink ? `${dir}/watched/communico.toml` : path;
  const original = `[server]
name = '${configTestName}'
port = 0
[store]
dir = '${dir}/store'
[media]
root = '${dir}/media'
[admin]
socket = '${socket}'
users = ['@alice:${configTestName}', '@bob:${configTestName}']
[admin.http]
bind = '${options.admin ? '127.0.0.1' : ''}'
port = 0
[federation]
enabled = false
[wellknown]
client = 'https://before.example'
clientmaxage = 12
`;
  await Deno.writeTextFile(path, original, { mode: 0o640 });
  if (options.symlink) {
    await Deno.mkdir(`${dir}/watched`);
    await Deno.symlink(path, watched);
  }
  const child = new DiagnosticCommand(Deno.execPath(), {
    args: metadata.tasks.start.split(' ').slice(1),
    env: { COMMUNICO_CONFIG: watched, DENO_NO_PROMPT: '1', ...options.env },
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  let stdout = '', stderr = '', ended = false;

  async function collect(
    stream: ReadableStream<Uint8Array>,
    log: (s: string) => void,
  ) {
    for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
      log(chunk);
    }
  }

  const completion = Promise.all([
    child.status,
    collect(child.stdout, (part) => {
      stdout += part;
    }),
    collect(child.stderr, (part) => {
      stderr += part;
    }),
  ]).then(function finished([status]) {
    ended = true;
    return status;
  });

  async function waitFor(pattern: RegExp): Promise<RegExpExecArray> {
    const deadline = Date.now() + 15000;
    for (;;) {
      const match = pattern.exec(`${stdout}\n${stderr}`);
      if (match) return match;
      assert(
        !ended && Date.now() < deadline,
        `${pattern}: ${stdout}\n${stderr}`,
      );
      await pause(20);
    }
  }

  async function stop() {
    if (!ended) child.kill('SIGTERM');
    const status = await bounded(completion);
    assert(status.success, `${stdout}\n${stderr}`);
  }

  async function dispose() {
    try {
      await stop();
    } finally {
      if (!ended) {
        child.kill('SIGKILL');
        await bounded(completion);
      }
      await Deno.remove(dir, { recursive: true });
    }
  }

  async function replace(text: string) {
    const stage = `${path}.edited`;
    await Deno.writeTextFile(stage, text, { mode: 0o640 });
    await Deno.rename(stage, path);
  }

  async function reloadUnix() {
    const result = await new DiagnosticCommand('curl', {
      args: [
        '--silent',
        '--show-error',
        '--max-time',
        '5',
        '--unix-socket',
        socket,
        '-H',
        'Content-Type: application/json',
        '-d',
        '{}',
        'http://localhost/v1/config/reload',
      ],
    }).output();
    assert(result.success, new TextDecoder().decode(result.stderr));
    const body = JSON.parse(new TextDecoder().decode(result.stdout));
    assert(body.ok);
    return body.result;
  }

  try {
    const [, matrixPort] = await waitFor(
      /Listening on http:\/\/(?:0\.0\.0\.0|localhost|\[::\]):(\d+)/,
    );
    const adminPort = options.admin
      ? (await waitFor(/admin-http: listening on http:\/\/127\.0\.0\.1:(\d+)/))[
        1
      ]
      : null;
    return {
      [Symbol.asyncDispose]: dispose,
      child,
      path,
      original,
      waitFor,
      replace,
      reloadUnix,
      matrix: `http://127.0.0.1:${matrixPort}`,
      admin: adminPort === null ? null : `http://127.0.0.1:${adminPort}`,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
