// api/engine/config.ts — TOML defaults, config overlay, COMMUNICO_* env.
// No in-code fallbacks (ruling 8): a missing or mistyped leaf is a
// startup error listing every problem, never a silent default. loadConfig
// is pure given its paths; config() loads lazily from conventional paths
// + Deno.env on first use.
import { parse } from '@std/toml';
import { dirname, join, resolve } from '@std/path';
import {
  type Config,
  envNameOf,
  type LeafType,
  leaves,
  nodePathOf,
  SCHEMA,
  type Schema,
} from './config-schema.ts';
import { parseCidr } from './preview/cidr.ts';
import { validateNumbers } from './config-numbers.ts';
import { splitServerName } from './federation/server-name.ts';
import { profileOf } from './tls/wire.ts';
import { lanHttpsProblems } from './tls/lan-policy.ts';
import { CONFIG_ENUMS, isSecretConfigLeaf } from './config-meta.ts';
import { resolveDefaultsPath } from './runtime-paths.ts';
import { MAX_FACADE_NODES } from './facade/protocol.ts';

export type { Config } from './config-schema.ts';
export { envNameOf, leaves, SCHEMA } from './config-schema.ts';

export type Source = 'defaults' | 'config' | 'env';
export type ConfigSources = Record<string, Source>;

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join('\n'));
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export function resolvePaths(
  cwd: string,
  env: Record<string, string>,
): { defaultsPath: string; configPath: string | null } {
  const defaultsPath = resolveDefaultsPath(cwd);
  const { targetPath, required } = configLocation(cwd, env);
  return {
    defaultsPath,
    configPath: overlayPath(targetPath, required),
  };
}

export function configLocation(cwd: string, env: Record<string, string>) {
  const required = Object.hasOwn(env, 'COMMUNICO_CONFIG');
  const targetPath = required
    ? resolve(cwd, env.COMMUNICO_CONFIG)
    : join(cwd, 'config/communico.toml');
  return { targetPath, required };
}

export function overlayPath(
  targetPath: string,
  required: boolean,
): string | null {
  if (required) return targetPath;
  try {
    Deno.statSync(targetPath);
    return targetPath;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw new ConfigError([`config: ${targetPath}: overlay file not readable`]);
  }
}

export function coerceEnv(
  type: LeafType,
  raw: string,
): { ok: true; value: unknown } | { ok: false } {
  switch (type) {
    case 'string':
      return { ok: true, value: raw };
    case 'int': {
      if (!/^-?\d+$/.test(raw)) return { ok: false };
      const n = Number(raw);
      if (!Number.isSafeInteger(n)) return { ok: false };
      return { ok: true, value: n };
    }
    case 'bool': {
      if (raw === 'true') return { ok: true, value: true };
      if (raw === 'false') return { ok: true, value: false };
      return { ok: false };
    }
    case 'list':
      return {
        ok: true,
        value: raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0),
      };
  }
}

export function tomlTypeOk(type: LeafType, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'int':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'bool':
      return typeof value === 'boolean';
    case 'list':
      return Array.isArray(value) &&
        value.every((item) => typeof item === 'string');
  }
}

function display(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  return JSON.stringify(value);
}

export function getByPath(obj: unknown, path: readonly string[]): unknown {
  let cur = obj;
  for (const p of path) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) {
      return undefined;
    }
    if (!Object.hasOwn(cur, p)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export function setByPath(
  obj: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  let cur = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const p = path[i];
    if (!Object.hasOwn(cur, p)) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[path[path.length - 1]] = value;
}

function resolveSchema(
  schema: Schema,
  parts: string[],
): 'leaf' | 'section' | 'unknown' {
  let cur: LeafType | Schema = schema;
  for (const part of parts) {
    if (typeof cur === 'string') return 'unknown';
    if (!Object.hasOwn(cur, part)) return 'unknown';
    cur = cur[part];
  }
  if (typeof cur === 'string') return 'leaf';
  return 'section';
}

function walkUnknown(
  obj: Record<string, unknown>,
  schema: Schema,
  path: string[],
  fileLabel: string,
  problems: string[],
): void {
  for (const [key, value] of Object.entries(obj)) {
    const next = [...path, key];
    if (!Object.hasOwn(schema, key)) {
      problems.push(
        `config: ${fileLabel}: unknown node ${nodePathOf(next)}`,
      );
      continue;
    }
    const spec = schema[key];
    if (typeof spec === 'string') continue;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      problems.push(
        `config: ${fileLabel}: expected table at ${nodePathOf(next)}`,
      );
      continue;
    }
    walkUnknown(
      value as Record<string, unknown>,
      spec,
      next,
      fileLabel,
      problems,
    );
  }
}

function adminHttpProblems(cfg: Config): string[] {
  const problems: string[] = [];
  const http = cfg.admin?.http;
  if (!http) return problems;
  if (typeof http.bind === 'string' && http.bind !== '') {
    if (cfg.server?.role === 'facade') {
      problems.push('config: admin.http.bind is only supported on home nodes');
    }
    if (/[\s\p{Cc}]/u.test(http.bind)) {
      problems.push(
        'config: admin.http.bind (COMMUNICO_ADMIN_HTTP_BIND): whitespace and control characters are not allowed',
      );
    }
  }
  for (const origin of http.origins ?? []) {
    if (!isExactHttpOrigin(origin)) {
      problems.push(
        `config: admin.http.origins (COMMUNICO_ADMIN_HTTP_ORIGINS): expected an exact HTTP(S) origin, got ${
          display(origin)
        }`,
      );
    }
  }
  return problems;
}

function isExactHttpOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      origin === url.origin && !origin.includes('*');
  } catch {
    return false;
  }
}

function readToml(
  path: string,
): { ok: true; value: Record<string, unknown>; text: string } | {
  ok: false;
  kind: 'missing' | 'read' | 'parse';
  detail: string;
} {
  let text: string;
  try {
    text = Deno.readTextFileSync(path);
  } catch (error) {
    return {
      ok: false,
      kind: error instanceof Deno.errors.NotFound ? 'missing' : 'read',
      detail: path,
    };
  }
  return parseToml(text);
}

function parseToml(text: string):
  | { ok: true; value: Record<string, unknown>; text: string }
  | { ok: false; kind: 'parse'; detail: string } {
  try {
    const value = parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, kind: 'parse', detail: 'not a table' };
    }
    return { ok: true, value: value as Record<string, unknown>, text };
  } catch {
    // Parser diagnostics can echo input, including write-only values.
    return { ok: false, kind: 'parse', detail: 'invalid TOML' };
  }
}

export function readConfigOverlay(path: string | null): {
  overlay: Record<string, unknown>;
  text: string | null;
} {
  if (path === null) return { overlay: {}, text: null };
  const input = readToml(path);
  if (input.ok) return { overlay: input.value, text: input.text };
  const message = input.kind === 'parse'
    ? `parse error: ${input.detail}`
    : input.kind === 'missing'
    ? 'missing overlay file'
    : 'overlay file not readable';
  throw new ConfigError([`config: ${path}: ${message}`]);
}

type ConfigInput = {
  defaultsPath: string;
  configPath: string | null;
  env: Record<string, string>;
};

export function loadConfig(opts: ConfigInput) {
  return loadConfigInput(opts, () => readConfigOverlay(opts.configPath));
}

export function validateConfigText(
  opts: ConfigInput & { configPath: string },
  text: string,
) {
  return loadConfigInput(opts, () => {
    const parsed = parseToml(text);
    if (parsed.ok) return { overlay: parsed.value, text };
    throw new ConfigError([
      `config: ${opts.configPath}: parse error: ${parsed.detail}`,
    ]);
  });
}

function loadConfigInput(
  opts: ConfigInput,
  readOverlay: () => ReturnType<typeof readConfigOverlay>,
) {
  const problems: string[] = [];
  const { env } = opts;

  const defaultsRead = readToml(opts.defaultsPath);
  let defaultsObj: Record<string, unknown> = {};
  if (defaultsRead.ok) {
    defaultsObj = defaultsRead.value;
  } else if (defaultsRead.kind === 'missing') {
    problems.push(`config: ${opts.defaultsPath}: missing defaults file`);
  } else if (defaultsRead.kind === 'read') {
    problems.push(`config: ${opts.defaultsPath}: defaults file not readable`);
  } else {
    problems.push(
      `config: ${opts.defaultsPath}: parse error: ${defaultsRead.detail}`,
    );
  }

  let input: ReturnType<typeof readConfigOverlay> = { overlay: {}, text: null };
  try {
    input = readOverlay();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    problems.push(...error.problems);
  }
  const configObj = input.overlay;

  if (defaultsRead.ok) {
    walkUnknown(defaultsObj, SCHEMA, [], opts.defaultsPath, problems);
  }
  if (opts.configPath !== null && Object.keys(configObj).length > 0) {
    walkUnknown(configObj, SCHEMA, [], opts.configPath, problems);
  }

  for (const key of Object.keys(env)) {
    if (!key.startsWith('COMMUNICO_')) continue;
    if (processOptions.has(key)) continue;
    const rest = key.slice('COMMUNICO_'.length);
    const parts = rest.toLowerCase().split('_');
    if (
      parts.some((p) => p.length === 0 || !/^[a-z0-9]+$/.test(p))
    ) {
      problems.push(`config: ${key}: unknown node ${parts.join('.')}`);
      continue;
    }
    const resolved = resolveSchema(SCHEMA, parts);
    if (resolved === 'unknown') {
      problems.push(`config: ${key}: unknown node ${parts.join('.')}`);
    } else if (resolved === 'section') {
      problems.push(`config: ${key}: names a section, not a value`);
    }
  }

  const built: Record<string, unknown> = {};
  const sources: Record<string, Source> = {};

  for (const [path, type] of leaves(SCHEMA)) {
    const envName = envNameOf(path);
    const node = nodePathOf(path);
    if (Object.hasOwn(env, envName)) {
      const coerced = coerceEnv(type, env[envName]);
      if (!coerced.ok) {
        problems.push(
          `config: ${node} (${envName}): expected ${type}, got ${
            display(env[envName])
          } (from env)`,
        );
        continue;
      }
      setByPath(built, path, coerced.value);
      sources[node] = 'env';
      continue;
    }
    const fromConfig = getByPath(configObj, path);
    if (fromConfig !== undefined) {
      if (!tomlTypeOk(type, fromConfig)) {
        problems.push(
          `config: ${node} (${envName}): expected ${type}, got ${
            isSecretConfigLeaf(node) ? '[redacted]' : display(fromConfig)
          } (from config)`,
        );
        continue;
      }
      setByPath(built, path, fromConfig);
      sources[node] = 'config';
      continue;
    }
    const fromDefaults = getByPath(defaultsObj, path);
    if (fromDefaults !== undefined) {
      if (!tomlTypeOk(type, fromDefaults)) {
        problems.push(
          `config: ${node} (${envName}): expected ${type}, got ${
            isSecretConfigLeaf(node) ? '[redacted]' : display(fromDefaults)
          } (from defaults)`,
        );
        continue;
      }
      setByPath(built, path, fromDefaults);
      sources[node] = 'defaults';
      continue;
    }
    problems.push(
      `config: ${node} (${envName}): missing — add it to defaults/communico.toml`,
    );
  }

  problems.push(...configValueProblems(built as Config, sources));
  if (problems.length > 0) throw new ConfigError(problems);
  return { config: built as Config, sources, ...input };
}

export function configValueProblems(
  config: Config,
  sources: Record<string, Source>,
): string[] {
  const built = config as Record<string, unknown>;
  const problems = validateNumbers(config);
  for (const [node, allowed] of Object.entries(CONFIG_ENUMS)) {
    const path = node.split('.');
    const value = getByPath(built, path);
    if (
      typeof value === 'string' &&
      !(allowed as readonly string[]).includes(value)
    ) {
      problems.push(
        `config: ${node} (${envNameOf(path)}): expected one of ${
          allowed.join(', ')
        }${path[0] === 'federation' ? `, got ${display(value)}` : ''}`,
      );
    }
  }
  const selected = built as Config;
  problems.push(...lanHttpsProblems(selected), ...adminHttpProblems(selected));
  if (
    Array.isArray(selected.facade?.nodes) &&
    selected.facade.nodes.length > MAX_FACADE_NODES
  ) {
    problems.push(
      `config: facade.nodes: at most ${MAX_FACADE_NODES} facades are supported`,
    );
  }
  const mode = selected.facade?.acme;
  if (mode === 'production' || mode === 'staging') {
    try {
      configuredTlsProfile(selected);
    } catch {
      problems.push(
        'config: server.name (COMMUNICO_SERVER_NAME): managed TLS requires a public DNS hostname (A-labels, no port or .home)',
      );
    }
    if (selected.server?.role === 'facade') {
      for (const leaf of ['cert', 'key']) {
        const source = sources[`federation.${leaf}`];
        if (source && source !== 'defaults') {
          problems.push(
            `config: federation.${leaf} (${
              envNameOf(['federation', leaf])
            }): explicit ${source} setting conflicts with managed facade TLS (facade.acme)`,
          );
        }
      }
    } else if (
      selected.server?.role === 'home' &&
      Array.isArray(selected.facade.nodes) &&
      (selected.facade.nodes.length < 1 ||
        selected.facade.nodes.length > MAX_FACADE_NODES)
    ) {
      problems.push(
        `config: facade.nodes: managed TLS requires 1-${MAX_FACADE_NODES} facades`,
      );
    }
  }
  const clientExtra = (built.wellknown as Record<string, unknown> | undefined)
    ?.clientextra;
  if (typeof clientExtra === 'string') {
    try {
      const extra: unknown = JSON.parse(clientExtra);
      if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) {
        throw new Error('not an object');
      }
    } catch {
      problems.push(
        'config: wellknown.clientextra (COMMUNICO_WELLKNOWN_CLIENTEXTRA): expected a JSON object encoded as a string',
      );
    }
  }
  const rtcUrl = (built.matrixrtc as Record<string, unknown> | undefined)
    ?.livekitserviceurl;
  if (typeof rtcUrl === 'string' && rtcUrl !== '') {
    try {
      const url = new URL(rtcUrl);
      if (
        !['http:', 'https:'].includes(url.protocol) || url.username ||
        url.password || url.hash
      ) throw new Error('invalid service URL');
    } catch {
      problems.push(
        'config: matrixrtc.livekitserviceurl (COMMUNICO_MATRIXRTC_LIVEKITSERVICEURL): expected absolute HTTP(S) URL without credentials or fragment',
      );
    }
  }
  const hierarchy = built.hierarchy as Record<string, unknown> | undefined;
  if (
    typeof hierarchy?.pagesize === 'number' &&
    typeof hierarchy.maxpagesize === 'number' &&
    hierarchy.pagesize > hierarchy.maxpagesize
  ) {
    problems.push(
      'config: hierarchy.pagesize: expected <= hierarchy.maxpagesize',
    );
  }

  for (const section of ['egress', 'preview', 'push', 'media', 'facade']) {
    const p = built[section] as Record<string, unknown> | undefined;
    if (!p) continue;
    for (
      const leaf of section === 'facade'
        ? ['homecidrs']
        : ['blocklist', 'allowlist']
    ) {
      const list = p[leaf];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item !== 'string') continue;
        if (parseCidr(item) === null) {
          problems.push(
            `config: ${section}.${leaf} (${
              envNameOf([section, leaf])
            }): malformed CIDR ${display(item)}`,
          );
        }
      }
    }
  }
  const pushCa = (built.push as Record<string, unknown> | undefined)?.cacerts;
  if (Array.isArray(pushCa)) {
    for (const path of pushCa) {
      if (typeof path !== 'string') continue;
      try {
        Deno.readTextFileSync(path);
      } catch {
        problems.push(
          `config: push.cacerts (COMMUNICO_PUSH_CACERTS): file not readable: ${
            display(path)
          }`,
        );
      }
    }
  }

  const federation = built.federation;
  if (
    federation !== null && typeof federation === 'object' &&
    !Array.isArray(federation)
  ) {
    const f = federation as Record<string, unknown>;
    const envOf = (leaf: string) => envNameOf(['federation', leaf]);
    const name = (built.server as Record<string, unknown> | undefined)?.name;
    if (
      f.serveserverwellknown === true && f.wellknown === '' &&
      typeof name === 'string'
    ) {
      try {
        splitServerName(name);
      } catch {
        problems.push(
          'config: server.name (COMMUNICO_SERVER_NAME): expected a Matrix server name for federation discovery',
        );
      }
    }
    // M5b delivery/history family: ordering rules across the leaves and
    // the backoff ceiling's ladder rule (plan §3.1).
    const intLeaf = (leaf: string): number | null => {
      const v = f[leaf];
      return typeof v === 'number' ? v : null;
    };
    const missinglimit = intLeaf('missinglimit');
    const missingmax = intLeaf('missingmax');
    if (
      missinglimit !== null && missingmax !== null && missinglimit > missingmax
    ) {
      problems.push(
        `config: federation.missinglimit (${
          envOf('missinglimit')
        }): expected <= federation.missingmax (${missingmax}), got ${missinglimit}`,
      );
    }
    const backfillbatch = intLeaf('backfillbatch');
    const backfillmax = intLeaf('backfillmax');
    if (
      backfillbatch !== null && backfillmax !== null &&
      backfillbatch > backfillmax
    ) {
      problems.push(
        `config: federation.backfillbatch (${
          envOf('backfillbatch')
        }): expected <= federation.backfillmax (${backfillmax}), got ${backfillbatch}`,
      );
    }
    const missingwaitms = intLeaf('missingwaitms');
    const missingbudgetms = intLeaf('missingbudgetms');
    if (
      missingwaitms !== null && missingbudgetms !== null &&
      missingwaitms >= missingbudgetms
    ) {
      problems.push(
        `config: federation.missingwaitms (${
          envOf('missingwaitms')
        }): expected < federation.missingbudgetms (${missingbudgetms}), got ${missingwaitms}`,
      );
    }
    const backoffStart = intLeaf('backoffstartmillihours');
    const backoffMax = intLeaf('backoffmaxmillihours');
    if (
      backoffStart !== null && backoffMax !== null && backoffStart >= 1 &&
      backoffMax >= 1
    ) {
      // the ceiling must be a rung on the ladder: start × 2^k, k >= 0
      const ratio = backoffMax / backoffStart;
      const k = Math.log2(ratio);
      if (!Number.isInteger(ratio) || !Number.isInteger(k) || k < 0) {
        const kLow = Math.max(0, Math.floor(Math.log2(Math.max(ratio, 1e-9))));
        const low = backoffStart * 2 ** kLow;
        const high = backoffStart * 2 ** (kLow + 1);
        problems.push(
          `config: federation.backoffmaxmillihours (${
            envOf('backoffmaxmillihours')
          }): must be backoffstartmillihours × 2^k (${backoffStart} × 2^k) — the neighbouring rungs are ${low} and ${high}, got ${backoffMax}`,
        );
      }
    }
    const cacerts = f.cacerts;
    if (Array.isArray(cacerts)) {
      for (const item of cacerts) {
        if (typeof item !== 'string') continue;
        try {
          Deno.openSync(item, { read: true }).close();
        } catch {
          problems.push(
            `config: federation.cacerts (${
              envOf('cacerts')
            }): file not readable: ${display(item)}`,
          );
        }
      }
    }
  }

  if (
    typeof (built.admin as Record<string, unknown> | undefined)?.socket ===
      'string' &&
    typeof (built.store as Record<string, unknown> | undefined)?.dir ===
      'string'
  ) {
    try {
      adminSocket(built as Config);
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  return problems;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function formatShellExports(config: Config): string {
  const lines: string[] = [];
  for (const [path, type] of leaves(SCHEMA)) {
    const value = getByPath(config, path);
    const rendered = type === 'list'
      ? (value as string[]).join(',')
      : String(value);
    lines.push(`export ${envNameOf(path)}=${shellQuote(rendered)}`);
  }
  return lines.join('\n') + '\n';
}

export type LoadedConfig = {
  config: Config;
  sources: Record<string, Source>;
  defaultsPath: string;
  configPath: string | null;
};

// Process controls, rather than leaves in the runtime configuration.
const processOptions = new Set([
  'COMMUNICO_CONFIG',
  'COMMUNICO_SETUP',
  'COMMUNICO_SETUP_BIND',
  'COMMUNICO_SETUP_DEFAULT_ADMIN_BIND',
  'COMMUNICO_SETUP_PORT',
  'COMMUNICO_SETUP_ROLE',
]);

let _loaded: LoadedConfig | undefined;
let _base: Config | undefined;
let _bootInput:
  & ReturnType<typeof configLocation>
  & Pick<ReturnType<typeof loadConfig>, 'overlay' | 'config' | 'sources'>;

function installBootConfig(
  { defaultsPath, configPath }: Pick<
    LoadedConfig,
    'defaultsPath' | 'configPath'
  >,
  location: ReturnType<typeof configLocation>,
  { config, sources, overlay }: ReturnType<typeof loadConfig>,
): LoadedConfig {
  _bootInput = { ...location, config, sources, overlay };
  _base = structuredClone(config);
  _loaded = { config, sources, defaultsPath, configPath };
  return _loaded;
}

function ensureLoaded(): LoadedConfig {
  if (_loaded) return _loaded;
  const env = Deno.env.toObject();
  const cwd = Deno.cwd();
  const { defaultsPath, configPath } = resolvePaths(cwd, env);
  return installBootConfig(
    { defaultsPath, configPath },
    configLocation(cwd, env),
    loadConfig({ defaultsPath, configPath, env }),
  );
}

/** Give the first app its validated config while the setup listener still owns boot. */
export function stageInitialBootConfig(
  opts: ConfigInput & { configPath: string },
  validated: ReturnType<typeof loadConfig>,
) {
  const previous = { loaded: _loaded, base: _base, input: _bootInput };
  installBootConfig(opts, {
    targetPath: opts.configPath,
    required: Object.hasOwn(opts.env, 'COMMUNICO_CONFIG'),
  }, validated);
  return function discardStagedConfig() {
    _loaded = previous.loaded;
    _base = previous.base;
    _bootInput = previous.input;
  };
}

/** Memoized accessor. Pure tests that only call loadConfig never hit this. */
export function config(): Config {
  return ensureLoaded().config;
}

export function loadedConfig(): LoadedConfig {
  return ensureLoaded();
}

/** Re-read boot inputs before handing a newly configured process to its runtime. */
export function reloadBootConfig(): LoadedConfig {
  _loaded = undefined;
  return ensureLoaded();
}

export function bootConfigInput() {
  const { defaultsPath } = ensureLoaded();
  return { ..._bootInput, defaultsPath };
}

export function publishReloadedConfig(loaded: LoadedConfig): void {
  _loaded = loaded;
}

export type ConfigPatch = {
  egress?: Partial<Config['egress']>;
  facade?: Partial<Config['facade']>;
  wellknown?: Partial<Omit<Config['wellknown'], 'support'>> & {
    support?: {
      page?: string;
      admin?: Partial<Config['wellknown']['support']['admin']>;
      security?: Partial<Config['wellknown']['support']['security']>;
    };
  };
  turn?: Partial<Config['turn']>;
  matrixrtc?: Partial<Config['matrixrtc']>;
  directory?: Partial<Config['directory']>;
  openid?: Partial<Config['openid']>;
  peeking?: Partial<Config['peeking']>;
  hierarchy?: Partial<Config['hierarchy']>;
  uia?: Partial<Config['uia']>;
  delayedevents?: Partial<Config['delayedevents']>;
  slidingsync?: Partial<Config['slidingsync']>;
  push?: {
    readretentiondays?: number;
    deliverygiveuphours?: number;
    blocklist?: string[];
    allowlist?: string[];
    cacerts?: string[];
  };
  server?: {
    role?: string;
    name?: string;
    port?: number;
    shutdowngraceseconds?: number;
    maxrequestbytes?: number;
    admincontact?: string;
  };
  admin?: Partial<Omit<Config['admin'], 'http'>> & {
    http?: Partial<Config['admin']['http']>;
  };
  media?: Partial<Omit<Config['media'], 'cache'>> & {
    cache?: {
      maxbytes?: number;
      remote?: Partial<Config['media']['cache']['remote']>;
      thumbnail?: Partial<Config['media']['cache']['thumbnail']>;
    };
  };
  encryption?: {
    allowunencryptedcreation?: boolean;
    allowunencryptedjoining?: boolean;
    allowunencryptedmessages?: boolean;
    allowunencryptedreactions?: boolean;
  };
  e2ee?: {
    maxrequestbytes?: number;
    maxkeybytes?: number;
    maxkeys?: number;
    maxonetimekeys?: number;
    maxinboxmessages?: number;
    maxdestinationmessages?: number;
    maxbackupsessions?: number;
    maxbackupversions?: number;
    maxbackupbytes?: number;
  };
  preview?: {
    enabled?: boolean;
    maxbytes?: number;
    blocklist?: string[];
    allowlist?: string[];
  };
  store?: Partial<Config['store']>;
  federation?: {
    enabled?: boolean;
    port?: number;
    cert?: string;
    key?: string;
    cacerts?: string[];
    keyvalidityhours?: number;
    keychange?: string;
    mode?: string;
    serveserverwellknown?: boolean;
    wellknown?: string;
    wellknownmaxage?: number;
    connectms?: number;
    timeoutms?: number;
    maxbytes?: number;
    wellknownhours?: number;
    wellknownmaxhours?: number;
    wellknownerrorhours?: number;
    keyfailminutes?: number;
    witnesses?: number;
    pendingmax?: number;
    pendingdays?: number;
    lookups?: string;
    publicrooms?: boolean;
    missingwaitms?: number;
    missinglimit?: number;
    missingbudgetms?: number;
    missingmax?: number;
    backfillbatch?: number;
    backfillmax?: number;
    bulkmaxbytes?: number;
    backoffstartmillihours?: number;
    backoffmaxmillihours?: number;
    refusedmillihours?: number;
    ungroundedmillihours?: number;
    txnhours?: number;
  };
};

/** Deep-merge over the originally loaded config. Legal under tests/ only. */
export function setConfigForTests(partial: ConfigPatch): void {
  ensureLoaded();
  const merged = structuredClone(_base) as Record<string, unknown>;
  for (const [path] of leaves(SCHEMA)) {
    const value = getByPath(partial, path);
    if (value !== undefined) setByPath(merged, path, value);
  }
  _loaded = { ..._loaded!, config: merged as Config };
}

/** The homeserver's DNS name (single source since M0). */
export function serverName(): string {
  return config().server.name;
}

/** The one listener's port. */
export function appPort(): number {
  return config().server.port;
}

export function allowLocalRestoreKeysQuery(): boolean {
  return config().facade.allowlocalrestorekeysquery;
}

export function configuredTlsProfile(c: Config = config()) {
  const { acme: environment } = c.facade;
  if (environment === 'off') return;
  const name = c.server.name;
  if (typeof name !== 'string' || !/^[A-Za-z0-9.-]+$/.test(name)) {
    return profileOf({ name: undefined, environment });
  }
  // DNS is case insensitive; the configured Matrix identity is not rewritten.
  return profileOf({ name: name.toLowerCase(), environment });
}

/** Shared by the listener and operator clients; never opens the store. */
export function adminSocket(c: Config = config()): string {
  return validateAdminSocketPath(
    c.admin.socket === ''
      ? join(dirname(resolve(c.store.dir)), 'admin.sock')
      : c.admin.socket,
  );
}

/** Linux sun_path reserves one of its 108 bytes for the terminating NUL. */
export function validateAdminSocketPath(value: string): string {
  const path = resolve(value);
  const length = new TextEncoder().encode(path).length;
  if (length > 107) {
    throw new Error(
      `admin socket path exceeds 107 bytes: ${path} (${length} bytes)`,
    );
  }
  return path;
}
