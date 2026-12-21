import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from '@std/assert';
import { join } from '@std/path';
import { parse } from '@std/yaml';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';

const deployment = 'deploy/digitalocean';
const launcher = join(deployment, 'create-droplet.sh');
const motd = join(deployment, 'packer/first-boot-motd.sh');
const cloudInit = join(deployment, 'cloud-init-facade.yaml');
const installerPath = '/var/lib/cloud/instance/communico-facade-install.sh';
const releaseBase = 'https://github.com/thrudhame/communico/releases';
const decoder = new TextDecoder();

async function config() {
  const yaml = await Deno.readTextFile(cloudInit);
  assert(yaml.startsWith('#cloud-config\n'));
  return parse(yaml) as {
    packages: string[];
    write_files: Array<{ path: string; permissions: string; content: string }>;
    runcmd: string[][];
  };
}

function runBash(args: string[], env: Record<string, string>) {
  return new DiagnosticCommand('/bin/bash', {
    args,
    clearEnv: true,
    env,
  }).output();
}

async function withTools(
  scripts: Record<string, string>,
  check: (path: string, env: Record<string, string>) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'digitalocean-' });
  try {
    for (const [name, script] of Object.entries(scripts)) {
      await Deno.writeTextFile(join(dir, name), script, { mode: 0o700 });
    }
    await check(dir, { PATH: `${dir}:${Deno.env.get('PATH')}`, TMPDIR: dir });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test('cloud-init installs the required packages and runs the non-root Facade service', async () => {
  const cloud = await config();
  assertEquals(cloud.packages, [
    'ca-certificates',
    'curl',
    'openssl',
    'gnupg',
    'ufw',
    'libcap2-bin',
  ]);
  assertEquals(cloud.runcmd, [[installerPath]]);
  const unit = cloud.write_files.find((file) =>
    file.path === '/etc/systemd/system/communico-facade.service'
  );
  assert(unit);
  assertEquals(unit.permissions, '0644');
  for (
    const setting of [
      'User=communico',
      'WorkingDirectory=/var/lib/communico',
      'Environment=COMMUNICO_CONFIG=/var/lib/communico/communico.toml',
      'Environment=COMMUNICO_SETUP_ROLE=facade',
      'ExecStart=/usr/local/bin/communico',
      'Restart=on-failure',
      'AmbientCapabilities=CAP_NET_BIND_SERVICE',
    ]
  ) {
    assert(unit.content.split('\n').includes(setting), setting);
  }
  const banner = cloud.write_files.find((file) =>
    file.path === '/etc/update-motd.d/99-communico-facade'
  );
  assert(banner);
  assertEquals(banner.permissions, '0755');
  assertEquals(banner.content, await Deno.readTextFile(motd));
});

Deno.test('deployment scripts pass bash syntax checks', async () => {
  const installer = (await config()).write_files.find((file) =>
    file.path === installerPath
  );
  assert(installer);
  await withTools({ installer: installer.content }, async (dir, env) => {
    for (const script of [launcher, motd, join(dir, 'installer')]) {
      const result = await runBash(['-n', script], env);
      assert(result.success, decoder.decode(result.stderr));
    }
  });
});

Deno.test('dry-run prints latest and pinned create commands without calling doctl', async () => {
  await withTools({ doctl: '#!/bin/sh\nexit 99\n' }, async (_, env) => {
    const latest = await runBash([launcher, '--dry-run'], env);
    assert(latest.success, decoder.decode(latest.stderr));
    const latestOutput = decoder.decode(latest.stdout);
    assertStringIncludes(latestOutput, `${releaseBase}/latest/download`);
    assertStringIncludes(
      latestOutput,
      'doctl compute droplet create communico-facade --region nyc3 --size s-1vcpu-1gb --image ubuntu-24-04-x64',
    );
    assertMatch(
      latestOutput,
      /--user-data-file \S*\/cloud-init-facade\.yaml --wait/,
    );

    const pinned = await runBash([
      launcher,
      '--dry-run',
      '--version',
      'v0.1.0',
      '--name',
      'my-facade',
      '--region',
      'sfo3',
      '--size',
      's-1vcpu-2gb',
      '--ssh-keys',
      '123',
    ], env);
    assert(pinned.success, decoder.decode(pinned.stderr));
    const pinnedOutput = decoder.decode(pinned.stdout);
    assertStringIncludes(pinnedOutput, `${releaseBase}/download/v0.1.0`);
    assertStringIncludes(
      pinnedOutput,
      'doctl compute droplet create my-facade --region sfo3 --size s-1vcpu-2gb',
    );
    assertStringIncludes(pinnedOutput, '--ssh-keys 123');
    assert(!pinnedOutput.includes('/latest/download'));

    const invalid = await runBash([
      launcher,
      '--dry-run',
      '--version',
      'v0.1.0&bad',
    ], env);
    assert(!invalid.success);
    assertStringIncludes(
      decoder.decode(invalid.stderr),
      '--version must be latest or vX.Y.Z',
    );
  });
});

Deno.test('launcher sends pinned cloud-init to doctl and prints the assigned IP', async () => {
  const doctl = `#!/bin/bash
set -euo pipefail
[[ "$1 $2 $3" == 'compute droplet create' ]]
while [[ $1 != --user-data-file ]]; do shift; done
cp "$2" "$TMPDIR/captured.yaml"
printf '123 192.0.2.20\\n'
`;
  await withTools({ doctl }, async (dir, env) => {
    const original = await Deno.readTextFile(cloudInit);
    const result = await runBash([launcher, '--version', 'v0.1.0'], env);
    assert(result.success, decoder.decode(result.stderr));
    assertStringIncludes(
      decoder.decode(result.stdout),
      'Open http://192.0.2.20/ to pair your Communico Facade',
    );
    assertEquals(
      await Deno.readTextFile(join(dir, 'captured.yaml')),
      original.replace(
        `${releaseBase}/latest/download`,
        `${releaseBase}/download/v0.1.0`,
      ),
    );
    assertEquals(await Deno.readTextFile(cloudInit), original);
  });
});

Deno.test('installer checks the release asset before installation, including the combined manifest fallback', async () => {
  const installer = (await config()).write_files.find((file) =>
    file.path === installerPath
  );
  assert(installer);
  assertMatch(installer.content, /sha256sum -c --strict/);
  const record = '#!/bin/sh\nprintf "%s %s\\n" "\${0##*/}" "$*"\n';
  const curl = `#!/bin/bash
set -euo pipefail
binary=communico-linux-x86_64
url=\${!#}
while [[ $1 != --output ]]; do shift; done
output=$2
case "$url" in
  '${releaseBase}/latest/download/'"$binary") printf 'test release\\n' > "$output" ;;
  '${releaseBase}/latest/download/'"$binary.sha256")
    if [[ $CHECKSUM == manifest ]]; then
      printf 404
    else
      sha256sum "$binary" > "$output"
      if [[ $CHECKSUM == mismatch ]]; then printf 'tampered\\n' > "$binary"; fi
      printf 200
    fi
    ;;
  '${releaseBase}/latest/download/SHA256SUMS')
    sha256sum "$binary" > "$output"
    printf 'other checksum  communico-linux-arm64\\n' >> "$output"
    ;;
  *) exit 2 ;;
esac
`;
  await withTools({
    installer: installer.content,
    curl,
    getent: '#!/bin/sh\nexit 1\n',
    useradd: record,
    install: record,
    setcap: record,
    ufw: record,
    systemctl: record,
  }, async (dir, env) => {
    const script = join(dir, 'installer');
    const latest = await runBash([script], { ...env, CHECKSUM: 'asset' });
    assert(latest.success, decoder.decode(latest.stderr));
    assertEquals(decoder.decode(latest.stdout).trimEnd().split('\n'), [
      'communico-linux-x86_64: OK',
      'useradd --system --user-group --home-dir /var/lib/communico --shell /usr/sbin/nologin communico',
      'install -d -o communico -g communico -m 0750 /var/lib/communico',
      'install -m 0755 communico-linux-x86_64 /usr/local/bin/communico',
      'setcap cap_net_bind_service=+ep /usr/local/bin/communico',
      'ufw allow 22/tcp',
      'ufw allow 80/tcp',
      'ufw allow 443/tcp',
      'ufw allow 8443/tcp',
      'ufw allow 8448/tcp',
      'ufw --force enable',
      'systemctl daemon-reload',
      'systemctl enable --now communico-facade.service',
    ]);

    const baked = await runBash([script, 'image'], {
      ...env,
      CHECKSUM: 'manifest',
    });
    assert(baked.success, decoder.decode(baked.stderr));
    assertStringIncludes(
      decoder.decode(baked.stdout),
      'systemctl enable communico-facade.service',
    );
    assert(!decoder.decode(baked.stdout).includes('--now'));

    const corrupt = await runBash([script], { ...env, CHECKSUM: 'mismatch' });
    assert(!corrupt.success);
    assertEquals(
      decoder.decode(corrupt.stdout),
      'communico-linux-x86_64: FAILED\n',
    );
  });
});

Deno.test('deployment files carry no hardcoded credentials', async () => {
  for (
    const path of [
      cloudInit,
      launcher,
      motd,
      join(deployment, 'packer/communico-facade.pkr.hcl'),
      join(deployment, 'README.md'),
    ]
  ) {
    const text = await Deno.readTextFile(path);
    assert(!/[^\t\n\r -~]/u.test(text), `non-ASCII text in ${path}`);
    assert(
      !/-----BEGIN [^\n]*PRIVATE KEY-----|(?:dop|doo|dor|ghp|github_pat)_[A-Za-z0-9_]{20,}/
        .test(text),
      path,
    );
    assert(
      !/^\s*(?:api_token|access_token|password|DIGITALOCEAN_TOKEN)\s*[:=]\s*["']?[^$\s]/mi
        .test(text),
      path,
    );
  }
});
