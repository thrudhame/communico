import { AdminHttpError } from '#engine/admin/errors.ts';
import { ConfigError, validateConfigText } from '#engine/config.ts';
import { dirname } from '@std/path';
import { stringify } from '@std/toml';

export function validateInitialConfig(
  targetPath: string,
  defaultsPath: string,
  overlay: Record<string, unknown>,
  env: Record<string, string>,
) {
  const text = stringify(overlay);
  try {
    const loaded = validateConfigText({
      defaultsPath,
      configPath: targetPath,
      env,
    }, text);
    return { ...loaded, text };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    throw new AdminHttpError(400, 'invalid_config', 'Invalid configuration', {
      problems: error.problems,
    });
  }
}

export function writeInitialConfig(
  targetPath: string,
  defaultsPath: string,
  overlay: Record<string, unknown>,
  env: Record<string, string>,
) {
  const loaded = validateInitialConfig(targetPath, defaultsPath, overlay, env);
  publishInitialConfig(targetPath, loaded.text);
}

export function publishInitialConfig(
  targetPath: string,
  validatedText: string,
) {
  const dir = dirname(targetPath);
  Deno.mkdirSync(dir, { recursive: true });
  const staged = Deno.makeTempFileSync({
    dir,
    prefix: '.setup-',
    suffix: '.toml',
  });
  try {
    Deno.writeTextFileSync(staged, validatedText);
    Deno.chmodSync(staged, 0o640);
    using file = Deno.openSync(staged, { read: true });
    file.syncSync();
    try {
      // A hard link publishes the already synced file atomically, with the
      // no-replace guarantee that a stat followed by rename cannot provide.
      Deno.linkSync(staged, targetPath);
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      throw new AdminHttpError(
        409,
        'config_conflict',
        'Setup configuration already exists',
      );
    }
  } catch (error) {
    try {
      Deno.removeSync(staged);
    } catch {
      // Preserve the original failure when best-effort staging cleanup fails.
    }
    throw error;
  }
  try {
    Deno.removeSync(staged);
  } catch {
    // targetPath is already published; never fail or trigger rollback on cleanup.
  }
}
