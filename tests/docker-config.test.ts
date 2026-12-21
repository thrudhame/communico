import { assert, assertEquals, assertMatch } from '@std/assert';
import { join, resolve } from '@std/path';
import { parse } from '@std/yaml';
import { loadConfig } from '#engine/config.ts';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';

const deployment = 'deploy/docker';
const entrypoint = 'entrypoint.sh';
const healthcheck = 'healthcheck.sh';
const image = 'ghcr.io/thrudhame/communico:latest';
const decoder = new TextDecoder();

function run(
  script: string,
  args: string[] = [],
  env: Record<string, string> = {},
) {
  return new DiagnosticCommand('/bin/sh', {
    args: [script, ...args],
    clearEnv: true,
    env: { PATH: Deno.env.get('PATH')!, ...env },
  }).output();
}

async function withScripts(
  binary: string,
  check: (dir: string) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'container-scripts-' });
  try {
    for (const script of [entrypoint, healthcheck]) {
      await Deno.copyFile(join(deployment, script), join(dir, script));
    }
    await Deno.writeTextFile(join(dir, 'communico'), binary, { mode: 0o700 });
    await check(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

function serveOnLoopback(handler: Deno.ServeHandler<Deno.NetAddr>) {
  return Deno.serve({
    hostname: '127.0.0.1',
    port: 0,
    onListen() {},
  }, handler);
}

Deno.test('container scripts are valid POSIX shell', async () => {
  for (const script of [entrypoint, healthcheck]) {
    const result = await run('-n', [join(deployment, script)]);
    assert(result.success, decoder.decode(result.stderr));
  }
});

Deno.test({
  name: 'non-root entrypoint preserves user, arguments and exit status',
  ignore: Deno.uid() === 0,
  async fn() {
    await withScripts(
      `#!/bin/sh\nprintf '%s\\n' "$(id -u)" "$@"\nexit 42\n`,
      async (dir) => {
        const result = await run(join(dir, entrypoint), ['rooms', 'a b'], {
          PUID: 'ignored',
          PGID: 'ignored',
        });
        assertEquals(result.code, 42, decoder.decode(result.stderr));
        assertEquals(
          decoder.decode(result.stdout),
          `${Deno.uid()}\nrooms\na b\n`,
        );
      },
    );
  },
});

Deno.test('healthcheck accepts Setup Mode, live Matrix and the configured port override', async () => {
  let setupRequired = true;
  await using setup = serveOnLoopback((request) =>
    new URL(request.url).pathname === '/api/v1/setup/status'
      ? Response.json({ setupRequired })
      : new Response(null, { status: 404 })
  );
  let matrixReady = true;
  await using matrix = serveOnLoopback((request) =>
    matrixReady && new URL(request.url).pathname === '/_matrix/client/versions'
      ? Response.json({ versions: ['v1.16'] })
      : new Response(null, { status: 503 })
  );
  // Test the healthcheck's interface to the existing `communico config` command.
  const binary = `#!/bin/sh
set -eu
test "$*" = config
test -f "$COMMUNICO_CONFIG"
port=\${COMMUNICO_SERVER_PORT:-$(cat -- "$COMMUNICO_CONFIG")}
printf '{"server":{"port":%s}}\\n' "$port"
`;
  await withScripts(binary, async (dir) => {
    const configPath = join(dir, 'operator config.toml');
    const env = {
      COMMUNICO_CONFIG: configPath,
      COMMUNICO_SETUP_PORT: String(setup.addr.port),
    };
    const script = join(dir, healthcheck);
    assert((await run(script, [], env)).success);

    setupRequired = false;
    assert(!(await run(script, [], env)).success);
    await Deno.writeTextFile(configPath, String(matrix.addr.port));
    assert((await run(script, [], env)).success);
    assert(
      !(await run(script, [], {
        ...env,
        COMMUNICO_SERVER_PORT: String(setup.addr.port),
      })).success,
    );

    await Deno.writeTextFile(configPath, String(setup.addr.port));
    const override = {
      ...env,
      COMMUNICO_SERVER_PORT: String(matrix.addr.port),
    };
    assert((await run(script, [], override)).success);
    matrixReady = false;
    assert(!(await run(script, [], override)).success);
  });
});

Deno.test('Compose templates use one image and persistent role-specific data', async () => {
  for (
    const [role, ports] of [
      ['home', ['80', '8008', '8009']],
      ['facade', ['80', '443', '8443', '8448']],
    ] as const
  ) {
    const template = parse(
      await Deno.readTextFile(
        join(deployment, `docker-compose.${role}.yml`),
      ),
    ) as {
      services: Record<string, {
        image: string;
        restart: string;
        environment: Record<string, string>;
        healthcheck: { test: string[] };
        ports: string[];
        volumes: string[];
      }>;
      volumes: Record<string, unknown>;
    };
    const service = template.services.communico;
    assertEquals(service.image, image);
    assertEquals(service.restart, 'unless-stopped');
    assertEquals(service.healthcheck.test, [
      'CMD',
      '/usr/local/bin/communico-healthcheck.sh',
    ]);
    assertEquals(
      service.ports.map((port) =>
        port.replace(/\$\{[A-Z_]+:-([^}]+)\}/g, '$1').split(':').at(-1)
      ),
      [...ports],
    );
    assertEquals(service.volumes, ['communico-data:/data']);
    assert(Object.hasOwn(template.volumes, 'communico-data'));
    assertEquals(
      service.environment.COMMUNICO_SETUP_ROLE,
      role === 'facade' ? 'facade' : undefined,
    );
  }
});

Deno.test('Dockerfile keeps Home and Facade default state inside the data volume', async () => {
  const dockerfile = await Deno.readTextFile('Dockerfile');
  assertMatch(dockerfile, /^RUN sh tools\/native-build\.sh\b/m);
  assertMatch(
    dockerfile,
    /^RUN deno task build:web && sh tools\/build-binary\.sh\b/m,
  );
  assertMatch(
    dockerfile,
    /^FROM docker\.io\/library\/debian:bookworm-slim AS runtime$/m,
  );
  assertMatch(
    dockerfile,
    /^RUN setcap cap_net_bind_service=\+ep \/usr\/local\/bin\/communico$/m,
  );
  assertMatch(dockerfile, /COMMUNICO_CONFIG=\/data\/communico\.toml\b/);
  assertMatch(dockerfile, /^WORKDIR \/data$/m);
  assertMatch(dockerfile, /^VOLUME \["\/data"\]$/m);
  assertMatch(dockerfile, /^HEALTHCHECK\b/m);
  assertMatch(
    dockerfile,
    /^ENTRYPOINT \["\/usr\/local\/bin\/communico-entrypoint\.sh"\]$/m,
  );
  const { config } = loadConfig({
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env: {},
  });
  assertEquals(resolve('/data', config.store.dir), '/data/.store');
  assertEquals(resolve('/data', config.media.root), '/data/.media');
});
