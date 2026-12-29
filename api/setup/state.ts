import {
  type Config,
  configLocation,
  type ConfigSources,
  loadConfig,
  overlayPath,
} from '#engine/config.ts';
import { resolveDefaultsPath } from '#engine/runtime-paths.ts';

export function formatBrowserUrl(bind: string, port: number): string {
  const host = bind === '0.0.0.0' || bind === '::'
    ? '<server-ip>'
    : bind.includes(':') && !bind.startsWith('[')
    ? `[${bind}]`
    : bind;
  return `http://${host}${port === 80 ? '' : `:${port}`}`;
}

export function initialAdminPortDefault(
  config: Config,
  sources: ConfigSources,
  listenPort: number,
): number {
  return sources['admin.http.port'] === 'env'
    ? config.admin.http.port
    : listenPort;
}

export function initialAdminBindDefault(
  config: Config,
  sources: ConfigSources,
  env: Record<string, string>,
): string | undefined {
  if (sources['admin.http.bind'] === 'env' && config.admin.http.bind) {
    return config.admin.http.bind;
  }
  const hint = env.COMMUNICO_SETUP_DEFAULT_ADMIN_BIND?.trim();
  if (hint) return hint;
  return undefined;
}

export function needsInitialSetup(cwd: string, env: Record<string, string>) {
  const defaultsPath = resolveDefaultsPath(cwd);
  loadConfig({ defaultsPath, configPath: null, env: {} });
  const { targetPath } = configLocation(cwd, env);
  if (
    overlayPath(targetPath, false) || env.COMMUNICO_SETUP === 'false' ||
    Object.hasOwn(env, 'COMMUNICO_SERVER_NAME') ||
    Object.hasOwn(env, 'COMMUNICO_SERVER_ROLE')
  ) return false as const;
  const defaultRole = env.COMMUNICO_SETUP_ROLE === 'facade' ? 'facade' : 'home';
  return { required: true as const, targetPath, defaultsPath, defaultRole };
}

export type InitialSetup = Exclude<ReturnType<typeof needsInitialSetup>, false>;

export function setupListenTarget(env: Record<string, string>) {
  const explicit = env.COMMUNICO_SETUP_PORT;
  return {
    hostname: env.COMMUNICO_SETUP_BIND || '0.0.0.0',
    preferredPort: explicit ? Number(explicit) : 80,
    fallbackPort: explicit ? null : 8000,
  };
}
