import type { AdminEventBus } from '#engine/admin/events.ts';
import type { AdminWarnings } from '#engine/admin/warnings.ts';
import { CONFIG_LEAVES, configLeafMeta } from '#engine/config-meta.ts';
import { configState, reloadConfig } from '#engine/config-reload.ts';
import { patchOverlayConfig } from '#engine/config-write.ts';
import { config, envNameOf, getByPath, loadedConfig } from '#engine/config.ts';
import { AdminHttpError } from './errors.ts';
import { decodePathPart, readAdminBody } from './input.ts';

export function configView() {
  const { config, sources } = loadedConfig();
  const {
    savedConfig,
    savedSources,
    revision,
    pendingRestart,
    restartRequired,
    lastReloadError,
  } = configState();
  const now = Date.now();
  const settings = CONFIG_LEAVES.map(function view(leaf) {
    const meta = configLeafMeta(leaf, now);
    const value = getByPath(config, leaf.path);
    return {
      key: leaf.key,
      ...meta,
      env: envNameOf(leaf.path),
      source: sources[leaf.key],
      savedSource: savedSources[leaf.key],
      value: meta.secret ? null : value,
      savedValue: meta.secret ? null : getByPath(savedConfig, leaf.path),
      ...(meta.secret
        ? { isSet: typeof value === 'string' && value.length > 0 }
        : {}),
    };
  });
  return {
    settings,
    revision,
    pendingRestart,
    restartRequired,
    lastReloadError,
  };
}

async function patchConfig(request: Request, userId: string) {
  const { expectedRevision, changes } = await readAdminBody(request, [
    'expectedRevision',
    'changes',
  ]);
  if (
    typeof expectedRevision !== 'string' || !changes ||
    typeof changes !== 'object' || Array.isArray(changes)
  ) {
    throw new AdminHttpError(
      400,
      'invalid_body',
      'Expected expectedRevision and an object of configuration changes',
    );
  }
  patchOverlayConfig({
    expectedRevision,
    changes: changes as Record<string, unknown>,
    actorUserId: userId,
  });
  return Response.json(configView());
}

export async function dispatchConfigRoute(
  request: Request,
  pathname: string,
  userId: string,
  warnings: AdminWarnings,
  events: AdminEventBus,
  now: () => number,
): Promise<Response | null> {
  switch (`${request.method} ${pathname}`) {
    case 'GET /api/v1/config':
      return Response.json(configView());
    case 'PATCH /api/v1/config':
      return await patchConfig(request, userId);
    case 'POST /api/v1/config/reload': {
      await readAdminBody(request, []);
      if (!reloadConfig().ok) {
        throw new AdminHttpError(
          400,
          'invalid_config',
          'Invalid configuration',
          {
            problems: configState().lastReloadError?.problems,
          },
        );
      }
      if (!config().admin.users.includes(userId)) {
        throw new AdminHttpError(401, 'unauthenticated', 'Sign in required');
      }
      return Response.json(configView());
    }
    case 'GET /api/v1/warnings':
      return Response.json({ warnings: await warnings.list(userId) });
  }
  const dismissal = /^\/api\/v1\/warnings\/([^/]+)\/dismiss$/.exec(pathname);
  if (request.method !== 'POST' || !dismissal) return null;
  await readAdminBody(request, []);
  await warnings.dismiss(userId, decodePathPart(dismissal[1]), now());
  events.emit('warnings');
  return new Response(null, { status: 204 });
}
