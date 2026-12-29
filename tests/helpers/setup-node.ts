import { assert } from '@std/assert';
import { fromFileUrl, join } from '@std/path';
import metadata from '#root/deno.json' with { type: 'json' };
import { DiagnosticCommand } from './child-diagnostics.ts';
import { bounded, pause } from './server-process.ts';

export const setupDomain = 'haven.example';
export const setupApi = '/api/v1/setup/';

export function freeSetupPort() {
  using listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  return listener.addr.port;
}

export async function setupNode(
  role: 'home' | 'facade',
  { withoutAssets = false, configFailure, env: overrides = {} }: {
    withoutAssets?: boolean;
    configFailure?: 'publication' | 'reload';
    env?: Record<string, string>;
  } = {},
) {
  const dir = await Deno.makeTempDir({ prefix: `${role}-` });
  const config = join(dir, 'communico.toml');
  const repo = fromFileUrl(new URL('../../', import.meta.url));
  if (withoutAssets) {
    await Deno.mkdir(join(dir, 'defaults'));
    await Deno.copyFile(
      join(repo, 'defaults/communico.toml'),
      join(dir, 'defaults/communico.toml'),
    );
  }
  const socket = join(dir, 'admin.sock');
  const env = {
    PATH: Deno.env.get('PATH') ?? '',
    HOME: Deno.env.get('HOME') ?? dir,
    TMPDIR: Deno.env.get('TMPDIR') ?? dir,
    TURSO_TMPDIR: Deno.env.get('TURSO_TMPDIR') ?? dir,
    DENO_DIR: Deno.env.get('DENO_DIR') ??
      join(Deno.env.get('HOME') ?? dir, '.cache/deno'),
    DENO_NO_PROMPT: '1',
    ...(configFailure && { DENO_TEST_SETUP_FAILURE: configFailure }),
    NO_COLOR: '1',
    COMMUNICO_CONFIG: config,
    COMMUNICO_SETUP_PORT: '0',
    COMMUNICO_SETUP_BIND: '127.0.0.1',
    COMMUNICO_SETUP_ROLE: role,
    COMMUNICO_STORE_DIR: join(dir, 'store'),
    COMMUNICO_MEDIA_ROOT: join(dir, 'media'),
    COMMUNICO_ADMIN_SOCKET: socket,
    COMMUNICO_SERVER_PORT: '0',
    COMMUNICO_FACADE_POLLSECONDS: '1',
    COMMUNICO_FACADE_RECONNECTMAXSECONDS: '2',
    ...overrides,
  };
  let active: ReturnType<typeof launch> | undefined;

  function launch() {
    const args = metadata.tasks.start.split(' ').slice(1);
    if (configFailure) {
      args[args.length - 1] = 'tests/fixtures/setup-config-failure.ts';
    }
    const child = new DiagnosticCommand(Deno.execPath(), {
      ...(withoutAssets && { cwd: dir }),
      args: withoutAssets
        ? [
          ...args.slice(0, -1),
          `--config=${join(repo, 'deno.json')}`,
          join(repo, 'main.ts'),
        ]
        : args,
      clearEnv: true,
      env,
    }).spawn();
    let log = '', ended = false;
    async function collect(stream: ReadableStream<Uint8Array>) {
      for await (const part of stream.pipeThrough(new TextDecoderStream())) {
        log += part;
      }
    }
    const completion = Promise.all([
      child.status,
      collect(child.stdout),
      collect(child.stderr),
    ]).then(([status]) => {
      ended = true;
      return status;
    });

    async function waitLog(pattern: RegExp) {
      const deadline = Date.now() + 20_000;
      while (!ended && Date.now() < deadline) {
        const match = pattern.exec(log);
        if (match) return match;
        await pause(25);
      }
      throw new Error(`Missing ${pattern} in ${role} log:\n${log}`);
    }

    async function stop() {
      if (ended) return;
      child.kill('SIGTERM');
      try {
        const status = await bounded(completion);
        assert(status.success || status.signal === 'SIGTERM', log);
      } finally {
        if (!ended) {
          child.kill('SIGKILL');
          await bounded(completion);
        }
      }
    }
    return {
      waitLog,
      stop,
      get log() {
        return log;
      },
    };
  }

  async function start() {
    await active?.stop();
    active = launch();
    return active;
  }

  async function startSetup() {
    const server = await start();
    const [, url] = await server.waitLog(
      /setup: open (http:\/\/127\.0\.0\.1:\d+)/,
    );
    return url;
  }

  async function close() {
    try {
      await active?.stop();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }

  return {
    dir,
    socket,
    config,
    start,
    startSetup,
    close,
    get process() {
      return active!;
    },
    [Symbol.asyncDispose]: close,
  };
}

export function postSetup(
  url: string,
  route: string,
  body: unknown,
  origin = url,
) {
  return fetch(`${url}${setupApi}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  });
}

export const setupHomeFields = {
  serverName: setupDomain,
  publicUrl: 'https://matrix.haven.example',
  username: 'mira',
  displayName: 'Mira Chen',
  password: 'x',
  mediaCacheBytes: 2 * 1024 ** 3,
  adminBind: '127.0.0.1',
  allowUnencryptedCreation: false,
  federationEnabled: false,
};

export async function assertSetupPortClosed(url: string) {
  const port = Number(new URL(url).port);
  try {
    (await Deno.connect({ hostname: '127.0.0.1', port })).close();
    throw new Error(`Setup port ${port} still accepts connections`);
  } catch (error) {
    if (!(error instanceof Deno.errors.ConnectionRefused)) throw error;
  }
}
