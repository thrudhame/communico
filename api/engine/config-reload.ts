import { createHash } from 'node:crypto';
import { CONFIG_LEAVES, configApply, type ConfigLeaf } from './config-meta.ts';
import {
  bootConfigInput,
  type Config,
  ConfigError,
  configValueProblems,
  getByPath,
  loadConfig,
  type LoadedConfig,
  loadedConfig,
  overlayPath,
  publishReloadedConfig,
  setByPath,
  type Source,
} from './config.ts';

type ReloadFailure = { ok: false; atMs: number; problems: string[] };
export type ConfigReload = {
  ok: boolean;
  atMs: number;
  revision: string;
  changedLive: ConfigLeaf[];
  changedUnused: ConfigLeaf[];
  changedRestartRequired: ConfigLeaf[];
  removedAdminUsers: string[];
};

type SavedState = {
  savedConfig: Config;
  savedSources: Record<string, Source>;
  revision: string;
  pendingRestart: ConfigLeaf[];
  lastReloadError: ReloadFailure | null;
};

let saved: SavedState | undefined;
// The text identifies the file generation published by the writer. A burst
// of notifications for that generation is already covered by its inline reload.
let writtenText: string | null = null;
const subscribers = new Set<(result: ConfigReload) => void>();

export function subscribeConfigReload(
  listener: (result: ConfigReload) => void,
): () => void {
  subscribers.add(listener);
  return function unsubscribe() {
    subscribers.delete(listener);
  };
}

// Preserve meaningful TOML values even when an environment override hides an
// ill-typed value. Only ordering and TOML spelling are irrelevant to revisions.
function canonicalValue(value: unknown): unknown {
  if (value instanceof Date) return ['date', value.toISOString()];
  if (Array.isArray(value)) return ['array', value.map(canonicalValue)];
  if (value !== null && typeof value === 'object') {
    const table = value as Record<string, unknown>;
    return [
      'table',
      Object.keys(table).sort().map(function entry(key) {
        return [key, canonicalValue(table[key])];
      }),
    ];
  }
  return [typeof value, String(value)];
}

export function overlayRevision(overlay: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(canonicalValue(overlay)))
    .digest('hex');
}

export function configState(): SavedState & { restartRequired: boolean } {
  if (!saved) {
    const boot = bootConfigInput();
    saved = {
      savedConfig: boot.config,
      savedSources: boot.sources,
      revision: overlayRevision(boot.overlay),
      pendingRestart: [],
      lastReloadError: null,
    };
  }
  return { ...saved, restartRequired: saved.pendingRestart.length !== 0 };
}

export function planConfigReload(
  running: Pick<LoadedConfig, 'config' | 'sources'>,
  candidate: Pick<LoadedConfig, 'config' | 'sources'>,
) {
  const next = structuredClone(candidate.config);
  const sources = { ...candidate.sources };
  const changedLive: ConfigLeaf[] = [];
  const changedUnused: ConfigLeaf[] = [];
  const pendingRestart: ConfigLeaf[] = [];
  for (const { key, path } of CONFIG_LEAVES) {
    const activeValue = getByPath(running.config, path);
    const savedValue = getByPath(candidate.config, path);
    const mode = configApply(key);
    if (mode === 'restart') {
      sources[key] = running.sources[key];
      if (JSON.stringify(activeValue) === JSON.stringify(savedValue)) continue;
      pendingRestart.push(key);
      setByPath(next, path, activeValue);
      continue;
    }
    if (JSON.stringify(activeValue) === JSON.stringify(savedValue)) continue;
    if (mode === 'live') changedLive.push(key);
    else changedUnused.push(key);
  }
  if (pendingRestart.length) {
    const problems = configValueProblems(next, sources);
    if (problems.length) throw new ConfigError(problems);
  }
  const remainingAdmins = new Set(next.admin.users);
  const removedAdminUsers = [...new Set(running.config.admin.users)].filter(
    function wasRemoved(user) {
      return !remainingAdmins.has(user);
    },
  );
  return {
    next,
    sources,
    changedLive,
    changedUnused,
    pendingRestart,
    removedAdminUsers,
  };
}

export function reloadConfig(
  { source }: { source?: 'watch' | 'write' } = {},
): ConfigReload {
  const before = configState();
  const atMs = Date.now();
  const running = loadedConfig();
  const { targetPath, defaultsPath, required } = bootConfigInput();
  let result: ConfigReload;
  try {
    const configPath = overlayPath(targetPath, required);
    const candidate = loadConfig({
      defaultsPath,
      configPath,
      env: Deno.env.toObject(),
    });
    const {
      next,
      sources,
      changedLive,
      changedUnused,
      pendingRestart,
      removedAdminUsers,
    } = planConfigReload(running, candidate);
    const revision = overlayRevision(candidate.overlay);
    result = {
      ok: true,
      atMs,
      revision,
      changedLive,
      changedUnused,
      removedAdminUsers,
      changedRestartRequired: pendingRestart,
    };
    if (
      source === 'watch' && writtenText !== null &&
      candidate.text === writtenText && !before.lastReloadError &&
      JSON.stringify(candidate.config) === JSON.stringify(before.savedConfig) &&
      JSON.stringify(candidate.sources) === JSON.stringify(before.savedSources)
    ) return result;
    writtenText = source === 'write' ? candidate.text : null;
    publishReloadedConfig({ config: next, sources, defaultsPath, configPath });
    saved = {
      savedConfig: candidate.config,
      savedSources: candidate.sources,
      revision,
      pendingRestart,
      lastReloadError: null,
    };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    writtenText = null;
    saved = {
      savedConfig: before.savedConfig,
      savedSources: before.savedSources,
      revision: before.revision,
      pendingRestart: before.pendingRestart,
      lastReloadError: { ok: false, atMs, problems: error.problems },
    };
    for (const problem of error.problems) {
      console.error(`config reload: ${problem}`);
    }
    result = {
      ok: false,
      atMs,
      revision: before.revision,
      changedLive: [],
      changedUnused: [],
      changedRestartRequired: [],
      removedAdminUsers: [],
    };
  }
  for (const listener of subscribers) listener(result);
  return result;
}
