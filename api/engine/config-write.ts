import { stringify } from '@std/toml';
import { basename, dirname, join } from '@std/path';
import { AdminHttpError } from './admin/errors.ts';
import { CONFIG_LEAVES } from './config-meta.ts';
import {
  bootConfigInput,
  ConfigError,
  envNameOf,
  loadConfig,
  loadedConfig,
  overlayPath,
  readConfigOverlay,
  setByPath,
  tomlTypeOk,
} from './config.ts';
import {
  configState,
  overlayRevision,
  planConfigReload,
  reloadConfig,
} from './config-reload.ts';

const leafByKey = new Map<string, typeof CONFIG_LEAVES[number]>(
  CONFIG_LEAVES.map((leaf) => [leaf.key, leaf]),
);

function resetLeaf(table: Record<string, unknown>, [part, ...rest]: string[]) {
  if (!Object.hasOwn(table, part)) return;
  if (!rest.length) {
    delete table[part];
    return;
  }
  const child = table[part] as Record<string, unknown>;
  resetLeaf(child, rest);
  if (!Object.keys(child).length) delete table[part];
}

export function overlayChanges(
  overlay: Record<string, unknown>,
  changes: Record<string, unknown>,
  env: Record<string, string>,
) {
  const next = structuredClone(overlay);
  for (const [key, value] of Object.entries(changes)) {
    const leaf = leafByKey.get(key);
    if (!leaf) {
      throw new AdminHttpError(
        400,
        'invalid_config',
        'Unknown configuration leaf',
        { key },
      );
    }
    const envName = envNameOf(leaf.path);
    if (Object.hasOwn(env, envName)) {
      throw new AdminHttpError(
        409,
        'env_overridden',
        `${key} is set by ${envName}`,
        {
          key,
          env: envName,
        },
      );
    }
    if (value === null) {
      resetLeaf(next, leaf.path);
    } else {
      if (!tomlTypeOk(leaf.type, value)) {
        throw new AdminHttpError(
          400,
          'invalid_config',
          `Expected ${leaf.type} for ${key}`,
          { key },
        );
      }
      setByPath(next, leaf.path, value);
    }
  }
  return next;
}

// The TOML serializer has no comment model. Keep the original comments as
// a preamble so manual annotations survive normalizing tables and assignments.
export function overlayComments(text: string): string[] {
  const comments: string[] = [];
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (quote[0] === '"' && char === '\\') {
        i++;
      } else if (text.startsWith(quote, i)) {
        i += quote.length - 1;
        if (quote.length === 3) {
          while (text[i + 1] === char) i++;
        }
        quote = '';
      }
    } else if (char === '"' || char === "'") {
      quote = text.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
      i += quote.length - 1;
    } else if (char === '#') {
      const end = text.indexOf('\n', i);
      comments.push(text.slice(i, end === -1 ? undefined : end).trimEnd());
      if (end === -1) break;
      i = end;
    }
  }
  return comments;
}

function conflict(): AdminHttpError {
  return new AdminHttpError(
    409,
    'config_conflict',
    'The saved configuration changed; read it again before editing',
  );
}

function writePath(targetPath: string, exists: boolean): string {
  if (exists) return Deno.realPathSync(targetPath);
  const parent = Deno.realPathSync(dirname(targetPath));
  return join(parent, basename(targetPath));
}

function validateAdminChange(users: readonly string[], actorUserId: string) {
  if (!users.includes(actorUserId)) {
    throw new AdminHttpError(
      400,
      'admin_self_lockout',
      'Keep your own user ID in admin.users',
    );
  }
}

export function patchOverlayConfig({ expectedRevision, changes, actorUserId }: {
  expectedRevision: string;
  changes: Record<string, unknown>;
  actorUserId: string;
}) {
  const { targetPath, defaultsPath, required } = bootConfigInput();
  const env = Deno.env.toObject();
  const running = loadedConfig();
  // Keep admission, staging, publication and the immediate reload in one
  // synchronous turn so concurrent HTTP PATCHes compare against the actual disk.
  if (!running.config.admin.users.includes(actorUserId)) {
    throw new AdminHttpError(401, 'unauthenticated', 'Sign in required');
  }
  const currentPath = overlayPath(targetPath, required);
  let current: ReturnType<typeof loadConfig>;
  try {
    current = loadConfig({ defaultsPath, configPath: currentPath, env });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    throw conflict();
  }
  if (overlayRevision(current.overlay) !== expectedRevision) throw conflict();
  // An external demotion can be on disk while the watcher event is queued.
  if (!current.config.admin.users.includes(actorUserId)) {
    throw new AdminHttpError(401, 'unauthenticated', 'Sign in required');
  }
  const next = overlayChanges(current.overlay, changes, env);
  const nextRevision = overlayRevision(next);
  if (nextRevision === expectedRevision) {
    reloadConfig();
    return configState();
  }

  Deno.mkdirSync(dirname(targetPath), { recursive: true });
  const destination = writePath(targetPath, current.text !== null);
  if (destination === Deno.realPathSync(defaultsPath)) {
    throw new AdminHttpError(
      409,
      'config_conflict',
      'The shipped defaults file cannot be edited',
    );
  }
  const mode = current.text === null ? null : Deno.statSync(destination).mode;
  const staged = Deno.makeTempFileSync({
    dir: dirname(destination),
    prefix: '.communico-',
    suffix: '.toml',
  });
  let renamed = false;
  try {
    try {
      const preamble = overlayComments(current.text ?? '');
      const rendered = [...preamble, stringify(next)].join('\n');
      Deno.writeTextFileSync(staged, rendered);
      const validated = loadConfig({ defaultsPath, configPath: staged, env });
      if (overlayRevision(validated.overlay) !== nextRevision) {
        throw new ConfigError([
          'Configuration values did not survive TOML serialization',
        ]);
      }
      validateAdminChange(validated.config.admin.users, actorUserId);
      planConfigReload(running, validated);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      throw new AdminHttpError(400, 'invalid_config', 'Invalid configuration', {
        problems: error.problems,
      });
    }
    if (mode !== null) Deno.chmodSync(staged, mode & 0o7777);
    using file = Deno.openSync(staged, { read: true });
    file.syncSync();
    const latestPath = overlayPath(targetPath, required);
    if (
      readConfigOverlay(latestPath).text !== current.text ||
      writePath(targetPath, latestPath !== null) !== destination
    ) throw conflict();
    Deno.renameSync(staged, destination);
    renamed = true;
  } finally {
    if (!renamed) Deno.removeSync(staged);
  }
  const result = reloadConfig({ source: 'write' });
  if (!result.ok) {
    throw new AdminHttpError(
      500,
      'reload_failed',
      'Configuration saved to disk, but live reload failed',
      {
        committed: true,
        revision: nextRevision,
        problems: configState().lastReloadError?.problems ?? [],
      },
    );
  }
  if (result.revision !== nextRevision) throw conflict();
  return configState();
}
