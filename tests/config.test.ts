// tests/config.test.ts — the config loader: merge order, leaf-only env,
// strict types, full error listing, COMMUNICO_CONFIG, absent overlay, shell
// quoting. Pure: temp files, no DB, no server.
import { assert, assertEquals, assertThrows } from '@std/assert';
import { dirname } from '@std/path';
import {
  allowLocalRestoreKeysQuery,
  coerceEnv,
  ConfigError,
  formatShellExports,
  loadConfig,
  loadedConfig,
  resolvePaths,
  setConfigForTests,
} from '#engine/config.ts';

const FULL = `[backup]
encrypt = false
passphrasefile = ""

[matrixrtc]
livekitserviceurl = ""

[directory]
allowanonymous = false

[delayedevents]
maxdelayms = 0
maxperuser = 100

[peeking]
maxevents = 50
maxtimeoutms = 30000

[openid]
tokenseconds = 3600

[uia]
sessionseconds = 172800
maxsessions = 10000

[slidingsync]
connectionseconds = 604800
maxconnections = 10000
maxconnectionsperdevice = 16
maxsnapshotbytes = 8388608
maxtimeoutms = 30000

[hierarchy]
pagesize = 50
maxpagesize = 100
maxdepth = 0
sessionseconds = 300
maxsessions = 1000
maxsessionsperuser = 100
maxrooms = 10000

[server]
name = "localhost"
role = "home"
port = 8008
shutdowngraceseconds = 10
maxrequestbytes = 13107200
admincontact = ""

[push]
readretentiondays = 30
deliverygiveuphours = 24
blocklist = []
allowlist = []
cacerts = []

[admin]
socket = ""
users = []

[facade]
acme = "off"
phase = "f1"
nodes = []
url = ""
nodeid = ""
pairfile = ""
linkport = 8449
linkcert = ""
linkkey = ""
linkcacerts = []
homecidrs = []
notify = "websocket"
pollseconds = 5
reconnectmaxseconds = 10
outbound = "direct"
replicaterooms = "local"
storagebudgetbytes = -1
mailboxmaxbytes = 0
mailboxmaxagedays = 0
maxofflinedays = 0
replicatecredentials = true
allowstaleauth = true
allowlocalrestorekeysquery = true
authmaxstalehours = 0
batchmaxbytes = 12500000
batchmaxitems = 1000

[wellknown]
client = ""
clientextra = "{}"
clientmaxage = 3600
identity = ""
[wellknown.support]
page = ""
[wellknown.support.admin]
mxids = []
emails = []
[wellknown.support.security]
mxids = []
emails = []

[turn]
uris = []
secret = ""
username = ""
password = ""
ttl = 3600

[media]
root = "./.media"
maxbytes = 52428800
timeoutms = 30000
maxfetches = 4
maxredirects = 5
maxpixels = 32000000
maxdimension = 10000
thumbnailms = 5000
thumbnailworkers = 2
maxvariants = 32
cleanupseconds = 3600
blocklist = []
allowlist = []
[media.cache]
maxbytes = 0
[media.cache.remote]
maxagedays = 0
unopenedday = 0
maxbytes = 0
[media.cache.thumbnail]
maxagedays = 0
unopenedday = 0
maxbytes = 0

[e2ee]
maxrequestbytes = 1048576
maxkeybytes = 65536
maxkeys = 1000
maxonetimekeys = 10000
maxinboxmessages = 10000
maxdestinationmessages = 1000
maxbackupsessions = 100000
maxbackupversions = 100
maxbackupbytes = 67108864

[encryption]
allowunencryptedcreation = false
allowunencryptedjoining = true
allowunencryptedmessages = false
allowunencryptedreactions = true

[preview]
enabled = false
maxbytes = 10485760
blocklist = []
allowlist = []

[egress]
blocklist = []
allowlist = []

[federation]
enabled = true
port = 8448
cert = "config/federation.crt"
key = "config/federation.key"
cacerts = []
keyvalidityhours = 168
keychange = "warn"
mode = "open"
serveserverwellknown = false
wellknown = ""
wellknownmaxage = 86400
connectms = 5000
timeoutms = 30000
maxbytes = 1048576
wellknownhours = 24
wellknownmaxhours = 48
wellknownerrorhours = 1
keyfailminutes = 5
witnesses = 3
pendingmax = 10000
pendingdays = 30
lookups = "known"
publicrooms = false
discoveryservers = 3
missingwaitms = 750
missinglimit = 10
missingbudgetms = 8000
missingmax = 20
backfillbatch = 50
backfillmax = 100
bulkmaxbytes = 67108864
backoffstartmillihours = 125
backoffmaxmillihours = 256000
refusedmillihours = 256000
ungroundedmillihours = 256000
txnhours = 24

[store]
dir = "./.store"
library = "./.native/libturso_ffi.so"
checkpointlogbytes = 4120000
maxopenfiles = 256
idleseconds = 300
`;

async function writeTree(
  files: Record<string, string>,
): Promise<string> {
  const dir = await Deno.makeTempDir();
  for (const [rel, body] of Object.entries(files)) {
    const path = `${dir}/${rel}`;
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, body);
  }
  return dir;
}

function loadFail(opts: Parameters<typeof loadConfig>[0]): string[] {
  try {
    loadConfig(opts);
    throw new Error('expected ConfigError');
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
}

Deno.test('merge order: defaults < config < env', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': FULL,
    'config/communico.toml': '[server]\nport = 8009\n',
  });
  const defaultsPath = `${dir}/defaults/communico.toml`;
  const configPath = `${dir}/config/communico.toml`;
  const fromDefaults = loadConfig({
    defaultsPath,
    configPath: null,
    env: {},
  });
  assertEquals(fromDefaults.config.server.port, 8008);
  assertEquals(fromDefaults.sources['server.port'], 'defaults');
  const fromConfig = loadConfig({
    defaultsPath,
    configPath,
    env: {},
  });
  assertEquals(fromConfig.config.server.port, 8009);
  assertEquals(fromConfig.sources['server.port'], 'config');
  const fromEnv = loadConfig({
    defaultsPath,
    configPath,
    env: { COMMUNICO_SERVER_PORT: '8010' },
  });
  assertEquals(fromEnv.config.server.port, 8010);
  assertEquals(fromEnv.sources['server.port'], 'env');
  assertEquals(fromEnv.config.server.name, 'localhost');
  assertEquals(fromEnv.sources['server.name'], 'defaults');
});

Deno.test('shared request size limit layers and rejects zero/negative values', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': FULL,
    'config/communico.toml': '[server]\nmaxrequestbytes = 2048\n',
  });
  const defaultsPath = dir + '/defaults/communico.toml';
  const configPath = dir + '/config/communico.toml';
  try {
    assertEquals(
      loadConfig({ defaultsPath, configPath: null, env: {} }).config.server
        .maxrequestbytes,
      13107200,
    );
    assertEquals(
      loadConfig({ defaultsPath, configPath, env: {} }).config.server
        .maxrequestbytes,
      2048,
    );
    assertEquals(
      loadConfig({
        defaultsPath,
        configPath,
        env: { COMMUNICO_SERVER_MAXREQUESTBYTES: '4096' },
      }).config.server.maxrequestbytes,
      4096,
    );
    for (const value of ['0', '-1']) {
      assert(
        loadFail({
          defaultsPath,
          configPath,
          env: { COMMUNICO_SERVER_MAXREQUESTBYTES: value },
        }).some((p) =>
          p.includes('server.maxrequestbytes') && p.includes('expected > 0')
        ),
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('discovery, TURN and whois settings layer by leaf and reject invalid expiry', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': FULL,
    'config/communico.toml':
      '[turn]\nuris = ["turn:relay.example"]\nttl = 600\n[wellknown]\nclient = "https://matrix.example/"\n[admin]\nusers = ["@admin:localhost"]\n',
  });
  const defaultsPath = dir + '/defaults/communico.toml';
  const configPath = dir + '/config/communico.toml';
  try {
    const base = loadConfig({ defaultsPath, configPath: null, env: {} }).config;
    assertEquals(base.turn.uris, []);
    assertEquals(base.wellknown.client, '');
    assertEquals(base.admin.users, []);
    const overlay = loadConfig({ defaultsPath, configPath, env: {} }).config;
    assertEquals(overlay.turn.uris, ['turn:relay.example']);
    assertEquals(overlay.turn.ttl, 600);
    assertEquals(overlay.wellknown.client, 'https://matrix.example/');
    assertEquals(overlay.admin.users, ['@admin:localhost']);
    const overridden = loadConfig({
      defaultsPath,
      configPath,
      env: {
        COMMUNICO_TURN_TTL: '0',
        COMMUNICO_TURN_URIS: '',
        COMMUNICO_ADMIN_USERS: '',
        COMMUNICO_WELLKNOWN_SUPPORT_SECURITY_EMAILS: 'security@example.org',
      },
    }).config;
    assertEquals(overridden.turn.ttl, 0);
    assertEquals(overridden.turn.uris, []);
    assertEquals(overridden.admin.users, []);
    assertEquals(overridden.wellknown.support.security.emails, [
      'security@example.org',
    ]);
    for (const ttl of ['-1', String(Number.MAX_SAFE_INTEGER)]) {
      assert(
        loadFail({ defaultsPath, configPath, env: { COMMUNICO_TURN_TTL: ttl } })
          .some((p) =>
            p.includes('turn.ttl') && p.includes('COMMUNICO_TURN_TTL')
          ),
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('well-known extra content is a JSON object and layers as one leaf', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': FULL,
    'config/communico.toml':
      `[wellknown]\nclientextra='{"org.example.local":true}'\n`,
  });
  const paths = {
    defaultsPath: dir + '/defaults/communico.toml',
    configPath: dir + '/config/communico.toml',
  };
  try {
    assertEquals(
      loadConfig({ ...paths, env: {} }).config.wellknown.clientextra,
      '{"org.example.local":true}',
    );
    const result = loadConfig({
      ...paths,
      env: {
        COMMUNICO_WELLKNOWN_CLIENTEXTRA: '{"org.example.env":[0]}',
        COMMUNICO_FEDERATION_SERVESERVERWELLKNOWN: 'true',
      },
    });
    assertEquals(
      result.config.wellknown.clientextra,
      '{"org.example.env":[0]}',
    );
    assertEquals(result.config.federation.serveserverwellknown, true);
    for (const value of ['{', 'null', '[]', 'true', '']) {
      assert(
        loadFail({ ...paths, env: { COMMUNICO_WELLKNOWN_CLIENTEXTRA: value } })
          .some((p) => p.includes('COMMUNICO_WELLKNOWN_CLIENTEXTRA')),
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('section env is an error; unknown node in env and in a file', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': FULL,
    'config/communico.toml': '[media]\nlimit = 1\n',
  });
  const defaultsPath = `${dir}/defaults/communico.toml`;
  const section = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_MEDIA: '1' },
  });
  assert(
    section.some((p) =>
      p.includes('COMMUNICO_MEDIA') && p.includes('names a section')
    ),
    `section: ${section.join('\n')}`,
  );
  const unknownEnv = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_MEDIA_NOSUCH: '1' },
  });
  assert(
    unknownEnv.some((p) =>
      p.includes('COMMUNICO_MEDIA_NOSUCH') && p.includes('unknown node')
    ),
    `unknown env: ${unknownEnv.join('\n')}`,
  );
  const unknownFile = loadFail({
    defaultsPath,
    configPath: `${dir}/config/communico.toml`,
    env: {},
  });
  assert(
    unknownFile.some((p) => p.includes('unknown node media.limit')),
    `unknown file: ${unknownFile.join('\n')}`,
  );
});

Deno.test('type strictness: bool TRUE/1 rejected; int 8008.0/abc rejected; list split+trim', () => {
  assertEquals(coerceEnv('bool', 'true'), { ok: true, value: true });
  assertEquals(coerceEnv('bool', 'false'), { ok: true, value: false });
  assertEquals(coerceEnv('bool', 'TRUE').ok, false);
  assertEquals(coerceEnv('bool', '1').ok, false);
  assertEquals(coerceEnv('int', '8008'), { ok: true, value: 8008 });
  assertEquals(coerceEnv('int', '8008.0').ok, false);
  assertEquals(coerceEnv('int', 'abc').ok, false);
  assertEquals(coerceEnv('list', ' a, b , '), {
    ok: true,
    value: ['a', 'b'],
  });
  assertEquals(coerceEnv('list', ''), { ok: true, value: [] });
});

Deno.test('int env 8008.0 and abc fail loadConfig naming the leaf', async () => {
  const dir = await writeTree({ 'defaults/communico.toml': FULL });
  const defaultsPath = `${dir}/defaults/communico.toml`;
  const dotted = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_SERVER_PORT: '8008.0' },
  });
  assert(
    dotted.some((p) =>
      p.includes('server.port') && p.includes('COMMUNICO_SERVER_PORT') &&
      p.includes('expected int') && p.includes('from env')
    ),
    `dotted: ${dotted.join('\n')}`,
  );
  const abc = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_SERVER_PORT: 'abc' },
  });
  assert(
    abc.some((p) => p.includes('expected int') && p.includes('"abc"')),
    `abc: ${abc.join('\n')}`,
  );
});

Deno.test('missing leaf in defaults lists node path and env name', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': `[server]
name = "localhost"
port = 8008

[media]
root = "./.media"
`,
  });
  const problems = loadFail({
    defaultsPath: `${dir}/defaults/communico.toml`,
    configPath: null,
    env: {},
  });
  assert(
    problems.some((p) =>
      p.includes('media.maxbytes') &&
      p.includes('COMMUNICO_MEDIA_MAXBYTES') &&
      p.includes('missing')
    ),
    `missing: ${problems.join('\n')}`,
  );
});

Deno.test('multiple problems reported together', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': `[server]
name = "localhost"
port = "x"

[media]
root = "./.media"
`,
  });
  const problems = loadFail({
    defaultsPath: `${dir}/defaults/communico.toml`,
    configPath: null,
    env: {},
  });
  assert(
    problems.some((p) =>
      p.includes('media.maxbytes') && p.includes('COMMUNICO_MEDIA_MAXBYTES')
    ),
    `maxbytes: ${problems.join('\n')}`,
  );
  assert(
    problems.some((p) =>
      p.includes('server.port') && p.includes('COMMUNICO_SERVER_PORT') &&
      p.includes('expected int')
    ),
    `port: ${problems.join('\n')}`,
  );
  assert(
    problems.length >= 2,
    `wanted ≥2 problems, got ${problems.join('\n')}`,
  );
});

Deno.test('COMMUNICO_CONFIG selects an alternative overlay file', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': FULL,
    'alt.toml': '[server]\nport = 8011\n',
  });
  const env = { COMMUNICO_CONFIG: `${dir}/alt.toml` };
  const paths = resolvePaths(dir, env);
  assertEquals(paths.configPath, `${dir}/alt.toml`);
  const loaded = loadConfig({
    defaultsPath: paths.defaultsPath,
    configPath: paths.configPath,
    env: {},
  });
  assertEquals(loaded.config.server.port, 8011);
  assertEquals(loaded.sources['server.port'], 'config');
});

Deno.test('absent config/communico.toml is fine', async () => {
  const dir = await writeTree({ 'defaults/communico.toml': FULL });
  const paths = resolvePaths(dir, {});
  assertEquals(paths.configPath, null);
  const loaded = loadConfig({
    defaultsPath: paths.defaultsPath,
    configPath: paths.configPath,
    env: {},
  });
  assertEquals(loaded.config.server.port, 8008);
});

Deno.test('[preview] enabled bool strictness; blocklist list; malformed CIDR', async () => {
  const dir = await writeTree({ 'defaults/communico.toml': FULL });
  const defaultsPath = `${dir}/defaults/communico.toml`;
  const enabled = loadConfig({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_PREVIEW_ENABLED: 'true' },
  });
  assertEquals(enabled.config.preview.enabled, true);
  assertEquals(enabled.sources['preview.enabled'], 'env');
  const badBool = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_PREVIEW_ENABLED: 'TRUE' },
  });
  assert(
    badBool.some((p) =>
      p.includes('preview.enabled') &&
      p.includes('COMMUNICO_PREVIEW_ENABLED') &&
      p.includes('expected bool')
    ),
    `bool: ${badBool.join('\n')}`,
  );
  const listed = loadConfig({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_PREVIEW_BLOCKLIST: '127.0.0.0/8, 10.0.0.0/8' },
  });
  assertEquals(listed.config.preview.blocklist, [
    '127.0.0.0/8',
    '10.0.0.0/8',
  ]);
  const overlayDir = await writeTree({
    'defaults/communico.toml': FULL,
    'config/communico.toml': '[preview]\nblocklist = ["not-a-cidr"]\n',
  });
  const malformed = loadFail({
    defaultsPath: `${overlayDir}/defaults/communico.toml`,
    configPath: `${overlayDir}/config/communico.toml`,
    env: {},
  });
  assert(
    malformed.some((p) =>
      p.includes('preview.blocklist') &&
      p.includes('COMMUNICO_PREVIEW_BLOCKLIST') &&
      p.includes('malformed CIDR') &&
      p.includes('not-a-cidr')
    ),
    `cidr: ${malformed.join('\n')}`,
  );
  const empty = loadConfig({
    defaultsPath,
    configPath: null,
    env: {},
  });
  assertEquals(empty.config.preview.blocklist, []);
  assertEquals(empty.config.preview.allowlist, []);
  assertEquals(empty.config.preview.enabled, false);
  assertEquals(empty.config.preview.maxbytes, 10485760);
});

Deno.test('[federation] 33 leaves, env names, enum/cap validation', async () => {
  const dir = await writeTree({ 'defaults/communico.toml': FULL });
  const defaultsPath = `${dir}/defaults/communico.toml`;
  const loaded = loadConfig({ defaultsPath, configPath: null, env: {} });
  const f = loaded.config.federation;
  assertEquals(f.enabled, true);
  assertEquals(f.port, 8448);
  assertEquals(f.cert, 'config/federation.crt');
  assertEquals(f.key, 'config/federation.key');
  assertEquals(f.cacerts, []);
  assertEquals(f.keyvalidityhours, 168);
  assertEquals(f.keychange, 'warn');
  assertEquals(f.mode, 'open');
  assertEquals(f.wellknown, '');
  assertEquals(f.wellknownmaxage, 86400);
  assertEquals(f.connectms, 5000);
  assertEquals(f.timeoutms, 30000);
  assertEquals(f.maxbytes, 1048576);
  assertEquals(f.wellknownhours, 24);
  assertEquals(f.wellknownmaxhours, 48);
  assertEquals(f.wellknownerrorhours, 1);
  assertEquals(f.keyfailminutes, 5);
  assertEquals(f.witnesses, 3);
  assertEquals(f.pendingmax, 10000);
  assertEquals(f.pendingdays, 30);
  assertEquals(f.lookups, 'known');
  assertEquals(f.missingwaitms, 750);
  assertEquals(f.missinglimit, 10);
  assertEquals(f.missingbudgetms, 8000);
  assertEquals(f.missingmax, 20);
  assertEquals(f.backfillbatch, 50);
  assertEquals(f.backfillmax, 100);
  assertEquals(f.bulkmaxbytes, 67108864);
  assertEquals(f.backoffstartmillihours, 125);
  assertEquals(f.backoffmaxmillihours, 256000);
  assertEquals(f.refusedmillihours, 256000);
  assertEquals(f.ungroundedmillihours, 256000);
  assertEquals(f.txnhours, 24);

  const fromEnv = loadConfig({
    defaultsPath,
    configPath: null,
    env: {
      COMMUNICO_FEDERATION_MODE: 'closed',
      COMMUNICO_FEDERATION_KEYCHANGE: 'block',
      COMMUNICO_FEDERATION_LOOKUPS: 'none',
      COMMUNICO_FEDERATION_WITNESSES: '5',
    },
  });
  assertEquals(fromEnv.config.federation.mode, 'closed');
  assertEquals(fromEnv.config.federation.keychange, 'block');
  assertEquals(fromEnv.config.federation.lookups, 'none');
  assertEquals(fromEnv.config.federation.witnesses, 5);
  assertEquals(fromEnv.sources['federation.mode'], 'env');

  const badKeychange = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_FEDERATION_KEYCHANGE: 'yolo' },
  });
  assert(
    badKeychange.some((p) =>
      p.includes('federation.keychange') &&
      p.includes('COMMUNICO_FEDERATION_KEYCHANGE') &&
      p.includes('accept, warn, block')
    ),
    `keychange: ${badKeychange.join('\n')}`,
  );
  const badMode = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_FEDERATION_MODE: 'half-open' },
  });
  assert(
    badMode.some((p) =>
      p.includes('federation.mode') && p.includes('open, closed')
    ),
    `mode: ${badMode.join('\n')}`,
  );
  const badLookups = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_FEDERATION_LOOKUPS: 'proxy' },
  });
  assert(
    badLookups.some((p) =>
      p.includes('federation.lookups') && p.includes('known, none')
    ),
    `lookups: ${badLookups.join('\n')}`,
  );
  const overCap = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_FEDERATION_KEYVALIDITYHOURS: '169' },
  });
  assert(
    overCap.some((p) =>
      p.includes('federation.keyvalidityhours') && p.includes('168')
    ),
    `cap: ${overCap.join('\n')}`,
  );
  const noWitnesses = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_FEDERATION_WITNESSES: '0' },
  });
  assert(
    noWitnesses.some((p) =>
      p.includes('federation.witnesses') && p.includes('>= 1')
    ),
    `witnesses: ${noWitnesses.join('\n')}`,
  );
});

Deno.test('[federation] M5b delivery/history leaves: ordering + ladder validation', async () => {
  const mk = async () => {
    const dir = await writeTree({ 'defaults/communico.toml': FULL });
    return `${dir}/defaults/communico.toml`;
  };
  // ordering: missinglimit <= missingmax
  let dp = await mk();
  let problems = loadFail({
    defaultsPath: dp,
    configPath: null,
    env: { COMMUNICO_FEDERATION_MISSINGLIMIT: '21' },
  });
  assert(
    problems.some((p) =>
      p.includes('federation.missinglimit') && p.includes('missingmax')
    ),
    `missinglimit>max: ${problems.join('\n')}`,
  );
  // ordering: backfillbatch <= backfillmax
  dp = await mk();
  problems = loadFail({
    defaultsPath: dp,
    configPath: null,
    env: { COMMUNICO_FEDERATION_BACKFILLBATCH: '101' },
  });
  assert(
    problems.some((p) =>
      p.includes('federation.backfillbatch') && p.includes('backfillmax')
    ),
    `backfillbatch>max: ${problems.join('\n')}`,
  );
  // ordering: missingwaitms < missingbudgetms
  dp = await mk();
  problems = loadFail({
    defaultsPath: dp,
    configPath: null,
    env: { COMMUNICO_FEDERATION_MISSINGWAITMS: '8000' },
  });
  assert(
    problems.some((p) =>
      p.includes('federation.missingwaitms') && p.includes('missingbudgetms')
    ),
    `wait>=budget: ${problems.join('\n')}`,
  );
  // the ladder rule: ceiling must be start × 2^k — 168000 is not a rung
  // and the error names the neighbours (128000 / 256000)
  dp = await mk();
  problems = loadFail({
    defaultsPath: dp,
    configPath: null,
    env: { COMMUNICO_FEDERATION_BACKOFFMAXMILLIHOURS: '168000' },
  });
  assert(
    problems.some((p) =>
      p.includes('federation.backoffmaxmillihours') &&
      p.includes('128000') && p.includes('256000')
    ),
    `ladder: ${problems.join('\n')}`,
  );
  // a rung passes (128000 = 125 × 2^10)
  dp = await mk();
  const ok = loadConfig({
    defaultsPath: dp,
    configPath: null,
    env: { COMMUNICO_FEDERATION_BACKOFFMAXMILLIHOURS: '128000' },
  });
  assertEquals(ok.config.federation.backoffmaxmillihours, 128000);
  // ungroundedmillihours allows 0 (drop); negatives refused
  dp = await mk();
  const zero = loadConfig({
    defaultsPath: dp,
    configPath: null,
    env: { COMMUNICO_FEDERATION_UNGROUNDEDMILLIHOURS: '0' },
  });
  assertEquals(zero.config.federation.ungroundedmillihours, 0);
  dp = await mk();
  problems = loadFail({
    defaultsPath: dp,
    configPath: null,
    env: { COMMUNICO_FEDERATION_UNGROUNDEDMILLIHOURS: '-1' },
  });
  assert(
    problems.some((p) => p.includes('federation.ungroundedmillihours')),
    `ungrounded<0: ${problems.join('\n')}`,
  );
  // >= 1 on the rest
  dp = await mk();
  problems = loadFail({
    defaultsPath: dp,
    configPath: null,
    env: { COMMUNICO_FEDERATION_REFUSEDMILLIHOURS: '0' },
  });
  assert(
    problems.some((p) =>
      p.includes('federation.refusedmillihours') && p.includes('>= 1')
    ),
    `refused<1: ${problems.join('\n')}`,
  );
});

Deno.test('[federation] cacerts must be readable files', async () => {
  const caFile = await Deno.makeTempFile();
  const dir = await writeTree({ 'defaults/communico.toml': FULL });
  const defaultsPath = `${dir}/defaults/communico.toml`;
  const ok = loadConfig({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_FEDERATION_CACERTS: caFile },
  });
  assertEquals(ok.config.federation.cacerts, [caFile]);
  const missing = loadFail({
    defaultsPath,
    configPath: null,
    env: { COMMUNICO_FEDERATION_CACERTS: `${dir}/no-such-ca.crt` },
  });
  assert(
    missing.some((p) =>
      p.includes('federation.cacerts') &&
      p.includes('COMMUNICO_FEDERATION_CACERTS') &&
      p.includes('not readable')
    ),
    `cacerts: ${missing.join('\n')}`,
  );
});

Deno.test('--shell printer quoting', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': FULL.replace(
      'name = "localhost"',
      `name = "it's localhost"`,
    ),
  });
  const loaded = loadConfig({
    defaultsPath: `${dir}/defaults/communico.toml`,
    configPath: null,
    env: {},
  });
  const shell = formatShellExports(loaded.config);
  assert(
    shell.includes(`export COMMUNICO_SERVER_NAME='it'\\''s localhost'`),
    `quoting: ${shell}`,
  );
  assert(
    shell.includes(`export COMMUNICO_SERVER_PORT='8008'`),
    `port: ${shell}`,
  );
});

Deno.test('push retention and delivery lifetime are layered, accept zero and reject negative values', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': FULL,
    'config/communico.toml':
      '[push]\nreadretentiondays = 7\ndeliverygiveuphours = 3\n',
  });
  const opts = {
    defaultsPath: `${dir}/defaults/communico.toml`,
    configPath: `${dir}/config/communico.toml`,
    env: {},
  };
  assertEquals(loadConfig(opts).config.push.readretentiondays, 7);
  assertEquals(loadConfig(opts).config.push.deliverygiveuphours, 3);
  assertEquals(
    loadConfig({ ...opts, env: { COMMUNICO_PUSH_DELIVERYGIVEUPHOURS: '0' } })
      .config.push.deliverygiveuphours,
    0,
  );
  assert(
    loadFail({ ...opts, env: { COMMUNICO_PUSH_DELIVERYGIVEUPHOURS: '-1' } })
      .some((problem) =>
        problem.includes('push.deliverygiveuphours') &&
        problem.includes('expected >= 0')
      ),
  );
  assertEquals(
    loadConfig({ ...opts, env: { COMMUNICO_PUSH_READRETENTIONDAYS: '0' } })
      .config.push.readretentiondays,
    0,
  );
  assert(
    loadFail({ ...opts, env: { COMMUNICO_PUSH_READRETENTIONDAYS: '-1' } }).some(
      (problem) =>
        problem.includes('push.readretentiondays') &&
        problem.includes('expected >= 0'),
    ),
  );
});

Deno.test('push gateway CIDRs and root files are validated in every layer', () => {
  const opts = {
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env: {},
  };
  for (const leaf of ['BLOCKLIST', 'ALLOWLIST']) {
    const error = (() => {
      try {
        loadConfig({ ...opts, env: { ['COMMUNICO_PUSH_' + leaf]: 'invalid' } });
      } catch (error) {
        return error;
      }
    })();
    assert(error instanceof ConfigError);
    assert(
      error.problems.some((problem) =>
        problem.includes('push.' + leaf.toLowerCase())
      ),
    );
  }
  const error = (() => {
    try {
      loadConfig({
        ...opts,
        env: { COMMUNICO_PUSH_CACERTS: 'missing-push-root.pem' },
      });
    } catch (error) {
      return error;
    }
  })();
  assert(error instanceof ConfigError);
  assert(error.problems.some((problem) => problem.includes('push.cacerts')));
});

Deno.test('public directory settings use complete defaults and strict leaf-wise file/env overrides', async () => {
  const dir = await writeTree({
    'defaults/communico.toml': FULL,
    'config/communico.toml':
      '[directory]\nallowanonymous = true\n[federation]\npublicrooms = true\n',
  });
  try {
    const paths = {
      defaultsPath: `${dir}/defaults/communico.toml`,
      configPath: `${dir}/config/communico.toml`,
    };
    const defaults = loadConfig({ ...paths, configPath: null, env: {} }).config;
    assertEquals(defaults.directory.allowanonymous, false);
    assertEquals(defaults.federation.publicrooms, false);
    const overlay = loadConfig({ ...paths, env: {} }).config;
    assertEquals(overlay.directory.allowanonymous, true);
    assertEquals(overlay.federation.publicrooms, true);
    const env = loadConfig({
      ...paths,
      env: {
        COMMUNICO_DIRECTORY_ALLOWANONYMOUS: 'false',
        COMMUNICO_FEDERATION_PUBLICROOMS: 'false',
      },
    }).config;
    assertEquals(env.directory.allowanonymous, false);
    assertEquals(env.federation.publicrooms, false);
    for (
      const leaf of [
        'COMMUNICO_DIRECTORY_ALLOWANONYMOUS',
        'COMMUNICO_FEDERATION_PUBLICROOMS',
      ]
    ) {
      assert(
        loadFail({ ...paths, env: { [leaf]: '1' } }).some((problem) =>
          problem.includes(leaf)
        ),
      );
    }
    await Deno.writeTextFile(
      paths.defaultsPath,
      FULL.replace('allowanonymous = false', ''),
    );
    assert(
      loadFail({ ...paths, configPath: null, env: {} }).some((problem) =>
        problem.includes('directory.allowanonymous')
      ),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('156 leaves total across the sections (the surface tripwire)', async () => {
  const dir = await writeTree({ 'defaults/communico.toml': FULL });
  const loaded = loadConfig({
    defaultsPath: `${dir}/defaults/communico.toml`,
    configPath: null,
    env: {},
  });
  const sections = loaded.config as unknown as Record<
    string,
    Record<string, unknown>
  >;
  const countLeaves = (value: unknown): number =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.values(value).reduce<number>((n, v) => n + countLeaves(v), 0)
      : 1;
  const counts = Object.entries(sections).map((
    [name, leaves],
  ): [string, number] => [name, countLeaves(leaves)]);
  assertEquals(counts, [
    ['server', 6],
    ['admin', 2],
    ['backup', 2],
    ['facade', 26],
    ['wellknown', 9],
    ['turn', 5],
    ['matrixrtc', 1],
    ['directory', 1],
    ['hierarchy', 7],
    ['uia', 2],
    ['delayedevents', 2],
    ['slidingsync', 5],
    ['peeking', 2],
    ['openid', 1],
    ['media', 20],
    ['encryption', 4],
    ['e2ee', 9],
    ['push', 5],
    ['store', 5],
    ['preview', 4],
    ['egress', 2],
    ['federation', 36],
  ]);
  assertEquals(
    counts.reduce((total, [, n]) => total + n, 0),
    156,
    'the whole config surface includes discovery, TURN, HTTP administrators, backup and facade role',
  );
});

Deno.test('UIA retention and hierarchy user capacity layer and reject zero/negative values', async () => {
  const dir = await writeTree({ 'defaults/communico.toml': FULL });
  const load = (env: Record<string, string>) =>
    loadConfig({
      defaultsPath: `${dir}/defaults/communico.toml`,
      configPath: null,
      env,
    });
  const loaded = load({
    COMMUNICO_UIA_SESSIONSECONDS: '60',
    COMMUNICO_UIA_MAXSESSIONS: '7',
    COMMUNICO_HIERARCHY_MAXSESSIONSPERUSER: '3',
  });
  assertEquals(loaded.config.uia, { sessionseconds: 60, maxsessions: 7 });
  assertEquals(loaded.config.hierarchy.maxsessionsperuser, 3);
  for (
    const key of [
      'COMMUNICO_UIA_SESSIONSECONDS',
      'COMMUNICO_UIA_MAXSESSIONS',
      'COMMUNICO_HIERARCHY_MAXSESSIONSPERUSER',
    ]
  ) {
    for (const value of ['0', '-1']) {
      assertThrows(() => load({ [key]: value }), ConfigError);
    }
  }
});

Deno.test('sliding sync connection limits layer independently and reject unsafe capacity', async () => {
  const dir = await writeTree({ 'defaults/communico.toml': FULL });
  try {
    const load = (env: Record<string, string>) =>
      loadConfig({
        defaultsPath: `${dir}/defaults/communico.toml`,
        configPath: null,
        env,
      });
    assertEquals(load({}).config.slidingsync, {
      connectionseconds: 604800,
      maxconnections: 10000,
      maxconnectionsperdevice: 16,
      maxsnapshotbytes: 8388608,
      maxtimeoutms: 30000,
    });
    const env = {
      COMMUNICO_SLIDINGSYNC_CONNECTIONSECONDS: '60',
      COMMUNICO_SLIDINGSYNC_MAXCONNECTIONS: '8',
      COMMUNICO_SLIDINGSYNC_MAXCONNECTIONSPERDEVICE: '2',
      COMMUNICO_SLIDINGSYNC_MAXSNAPSHOTBYTES: '1024',
      COMMUNICO_SLIDINGSYNC_MAXTIMEOUTMS: '0',
    };
    assertEquals(load(env).config.slidingsync, {
      connectionseconds: 60,
      maxconnections: 8,
      maxconnectionsperdevice: 2,
      maxsnapshotbytes: 1024,
      maxtimeoutms: 0,
    });
    for (const key of Object.keys(env)) {
      for (const value of ['-1', '9007199254740992']) {
        assertThrows(() => load({ [key]: value }), ConfigError);
      }
      if (!key.endsWith('MAXTIMEOUTMS')) {
        assertThrows(() => load({ [key]: '0' }), ConfigError);
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('peeking limits are layered and reject invalid capacities', () => {
  const loaded = loadConfig({
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env: {
      COMMUNICO_PEEKING_MAXEVENTS: '3',
      COMMUNICO_PEEKING_MAXTIMEOUTMS: '10',
    },
  });
  assertEquals(loaded.config.peeking, { maxevents: 3, maxtimeoutms: 10 });
  for (
    const env of [{ COMMUNICO_PEEKING_MAXEVENTS: '0' }, {
      COMMUNICO_PEEKING_MAXTIMEOUTMS: '-1',
    }] as Record<string, string>[]
  ) {
    assert(
      loadFail({
        defaultsPath: 'defaults/communico.toml',
        configPath: null,
        env,
      }).some((p) => p.includes('peeking.')),
    );
  }
});

Deno.test('hierarchy limits are layered and reject invalid capacities', () => {
  const fromEnv = loadConfig({
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env: {
      COMMUNICO_HIERARCHY_PAGESIZE: '7',
      COMMUNICO_HIERARCHY_MAXDEPTH: '4',
    },
  });
  assertEquals(fromEnv.config.hierarchy.pagesize, 7);
  assertEquals(fromEnv.config.hierarchy.maxdepth, 4);
  for (
    const key of [
      'PAGESIZE',
      'MAXPAGESIZE',
      'SESSIONSECONDS',
      'MAXSESSIONS',
      'MAXROOMS',
    ]
  ) {
    assert(
      loadFail({
        defaultsPath: 'defaults/communico.toml',
        configPath: null,
        env: { ['COMMUNICO_HIERARCHY_' + key]: '0' },
      }).some((p) => p.includes('hierarchy.')),
    );
  }
  assert(
    loadFail({
      defaultsPath: 'defaults/communico.toml',
      configPath: null,
      env: { COMMUNICO_HIERARCHY_PAGESIZE: '101' },
    }).some((p) => p.includes('maxpagesize')),
  );
});

Deno.test('media resource limits layer independently, cache retention is off/unlimited and private CIDRs require explicit allowance', async () => {
  const loaded = loadConfig({
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env: {
      COMMUNICO_MEDIA_CACHE_REMOTE_MAXAGEDAYS: '30',
      COMMUNICO_MEDIA_ALLOWLIST: '10.1.0.0/16',
    },
  });
  assertEquals(loaded.config.media.cache.remote, {
    maxagedays: 30,
    unopenedday: 0,
    maxbytes: 0,
  });
  assertEquals(loaded.config.media.cache.thumbnail, {
    maxagedays: 0,
    unopenedday: 0,
    maxbytes: 0,
  });
  assertEquals(loaded.config.media.cache.maxbytes, 0);
  assertEquals(loaded.config.media.allowlist, ['10.1.0.0/16']);
  const dir = await writeTree({ 'defaults/communico.toml': FULL });
  try {
    for (
      const [key, value] of Object.entries({
        COMMUNICO_MEDIA_MAXFETCHES: '0',
        COMMUNICO_MEDIA_TIMEOUTMS: '-1',
        COMMUNICO_MEDIA_MAXREDIRECTS: '-1',
        COMMUNICO_MEDIA_CACHE_THUMBNAIL_UNOPENEDDAY: '-1',
        COMMUNICO_MEDIA_ALLOWLIST: 'not-a-cidr',
      })
    ) {
      assert(
        loadFail({
          defaultsPath: dir + '/defaults/communico.toml',
          configPath: null,
          env: { [key]: value },
        }).some((message) => message.includes(key)),
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('local restore keys query uses a strict layered boolean', async function localRestoreKeysQueryConfig() {
  const defaultsPath = 'defaults/communico.toml';
  const name = 'COMMUNICO_FACADE_ALLOWLOCALRESTOREKEYSQUERY';
  const dir = await Deno.makeTempDir();
  const configPath = `${dir}/communico.toml`;
  const prior = loadedConfig().config;
  try {
    const shipped = loadConfig({ defaultsPath, configPath: null, env: {} });
    assertEquals(shipped.config.facade.allowlocalrestorekeysquery, true);
    await Deno.writeTextFile(
      configPath,
      '[facade]\nallowlocalrestorekeysquery = false\n',
    );
    const overlay = loadConfig({ defaultsPath, configPath, env: {} });
    setConfigForTests(overlay.config);
    assertEquals(allowLocalRestoreKeysQuery(), false);
    const env = loadConfig({
      defaultsPath,
      configPath,
      env: { [name]: 'true' },
    });
    setConfigForTests(env.config);
    assertEquals(allowLocalRestoreKeysQuery(), true);
    assert(
      loadFail({ defaultsPath, configPath, env: { [name]: '1' } }).some(
        (message) => message.includes(name),
      ),
    );
  } finally {
    setConfigForTests(prior);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('encryption controls have independent strict booleans and real shipped defaults', () => {
  const defaultsPath = 'defaults/communico.toml';
  assertEquals(
    loadConfig({ defaultsPath, configPath: null, env: {} }).config.encryption,
    {
      allowunencryptedcreation: false,
      allowunencryptedjoining: true,
      allowunencryptedmessages: false,
      allowunencryptedreactions: true,
    },
  );
  for (
    const leaf of [
      'allowunencryptedcreation',
      'allowunencryptedjoining',
      'allowunencryptedmessages',
      'allowunencryptedreactions',
    ]
  ) {
    const name = 'COMMUNICO_ENCRYPTION_' + leaf.toUpperCase();
    for (const value of ['true', 'false']) {
      const result = loadConfig({
        defaultsPath,
        configPath: null,
        env: { [name]: value },
      });
      assertEquals(
        result.config.encryption[leaf as keyof typeof result.config.encryption],
        value === 'true',
      );
      assertEquals(result.sources['encryption.' + leaf], 'env');
    }
    assert(
      loadFail({ defaultsPath, configPath: null, env: { [name]: '1' } }).some((
        problem,
      ) => problem.includes(name) && problem.includes('expected bool')),
    );
  }
});

Deno.test('remote discovery follows the spec by default and retains layered known/none opt-outs', () => {
  const defaultsPath = 'defaults/communico.toml';
  assertEquals(
    loadConfig({ defaultsPath, configPath: null, env: {} }).config.federation
      .lookups,
    'all',
  );
  for (const mode of ['all', 'known', 'none']) {
    const loaded = loadConfig({
      defaultsPath,
      configPath: null,
      env: { COMMUNICO_FEDERATION_LOOKUPS: mode },
    });
    assertEquals(loaded.config.federation.lookups, mode);
    assertEquals(loaded.sources['federation.lookups'], 'env');
  }
});

Deno.test('discovery server attempts follow the standard-server default and are admin configurable', () => {
  const load = (env: Record<string, string>) =>
    loadConfig({
      defaultsPath: 'defaults/communico.toml',
      configPath: null,
      env,
    }).config;
  const value = (env: Record<string, string>) =>
    (load(env).federation as unknown as Record<string, unknown>)
      .discoveryservers;
  assertEquals(value({}), 3);
  assertEquals(value({ COMMUNICO_FEDERATION_DISCOVERYSERVERS: '7' }), 7);
  for (const limit of ['0', '-1']) {
    assertThrows(
      () => load({ COMMUNICO_FEDERATION_DISCOVERYSERVERS: limit }),
      ConfigError,
      'discoveryservers',
    );
  }
});

Deno.test('shutdown grace defaults to ten seconds and rejects negative values', () => {
  const defaultsPath = 'defaults/communico.toml';
  assertEquals(
    loadConfig({ defaultsPath, configPath: null, env: {} }).config.server
      .shutdowngraceseconds,
    10,
  );
  for (const value of ['0', '3']) {
    assertEquals(
      loadConfig({
        defaultsPath,
        configPath: null,
        env: { COMMUNICO_SERVER_SHUTDOWNGRACESECONDS: value },
      }).config.server.shutdowngraceseconds,
      Number(value),
    );
  }
  assert(
    loadFail({
      defaultsPath,
      configPath: null,
      env: { COMMUNICO_SERVER_SHUTDOWNGRACESECONDS: '-1' },
    }).some((p) =>
      p.includes('server.shutdowngraceseconds') && p.includes('>= 0')
    ),
  );
});
