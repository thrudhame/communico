import { configLocation, loadConfig, overlayPath } from '#engine/config.ts';
import { resolveDefaultsPath } from '#engine/runtime-paths.ts';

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
