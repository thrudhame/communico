import { buildSetupCookie } from '#root/api/admin-http/auth.ts';
import { readAdminBody } from '#root/api/admin-http/input.ts';
import { AdminHttpError } from '#engine/admin/errors.ts';
import { createAdminSession } from '#engine/admin/sessions.ts';
import { createAdminUser } from '#engine/admin/users.ts';
import { closeApp, openApp } from '#engine/app.ts';
import { stageInitialBootConfig } from '#engine/config.ts';
import { checkLocalpart, verifyUserPassword } from '#engine/tenant/users.ts';
import { validateHomeListeners } from './listeners.ts';
import {
  setupDomain,
  setupHttpsUrl,
  setupInputError,
  setupText,
} from './input.ts';
import { publishInitialConfig, validateInitialConfig } from './config-init.ts';
import type { InitialSetup } from './state.ts';

export async function setupHome(
  request: Request,
  setup: InitialSetup,
  env: Record<string, string>,
  maxBytes: number,
  setupAddress: { hostname: string; port: number },
) {
  const body = await readAdminBody(request, [
    'serverName',
    'publicUrl',
    'username',
    'displayName',
    'password',
    'mediaCacheBytes',
    'adminBind',
    'adminPort',
    'allowUnencryptedCreation',
    'federationEnabled',
  ], maxBytes);
  const name = setupDomain(body.serverName);
  const clientUrl = setupHttpsUrl(body.publicUrl, 'Public Matrix URL');
  const localpart = checkLocalpart(body.username);
  const userId = `@${localpart}:${name}`;
  const bind = setupText(body.adminBind, 'Admin UI bind');
  const {
    password,
    displayName,
    adminPort,
    mediaCacheBytes,
    federationEnabled,
    allowUnencryptedCreation,
  } = body;
  if (
    typeof password !== 'string' || password.length === 0 ||
    (displayName !== undefined && typeof displayName !== 'string')
  ) throw setupInputError('Enter a password and an optional display name');
  if (
    typeof adminPort !== 'number' || !Number.isInteger(adminPort) ||
    adminPort < 1 || adminPort > 65535
  ) throw setupInputError('Admin UI port must be between 1 and 65535');
  if (
    typeof mediaCacheBytes !== 'number' ||
    !Number.isSafeInteger(mediaCacheBytes) ||
    mediaCacheBytes < 0 || typeof federationEnabled !== 'boolean' ||
    typeof allowUnencryptedCreation !== 'boolean'
  ) throw setupInputError('Invalid essential settings');

  const validated = validateInitialConfig(
    setup.targetPath,
    setup.defaultsPath,
    {
      server: { role: 'home', name },
      wellknown: {
        client: clientUrl.pathname === '/' ? clientUrl.origin : clientUrl.href,
      },
      admin: { users: [userId], http: { bind, port: adminPort } },
      media: { cache: { maxbytes: mediaCacheBytes } },
      encryption: { allowunencryptedcreation: allowUnencryptedCreation },
      federation: { enabled: federationEnabled },
    },
    env,
  );
  const { config } = validated;
  validateHomeListeners(config, setupAddress, userId);
  const discard = stageInitialBootConfig({
    defaultsPath: setup.defaultsPath,
    configPath: setup.targetPath,
    env,
  }, validated);
  try {
    await Deno.mkdir(config.media.root, { recursive: true });
    const app = await openApp();
    const users = await app.tenant.tx(
      (tx) =>
        tx.users.summaryPage({
          search: '',
          includeDeactivated: true,
          limit: 1,
          offset: 0,
        }),
      { readOnly: true },
    );
    if (users.total === 0) {
      await createAdminUser(app.tenant, {
        username: localpart,
        displayName,
        password,
      });
    } else if (
      users.total !== 1 ||
      !await verifyUserPassword(app.tenant, localpart, password)
    ) {
      throw new AdminHttpError(
        409,
        'store_initialized',
        'The configured store already contains accounts',
      );
    }
    const { session, token } = await createAdminSession(app.server, {
      userId,
      localpart,
    }, {
      nowMs: Date.now(),
      deviceName: '',
      userAgent: request.headers.get('User-Agent') ?? '',
    }, config);
    const response = Response.json({
      ok: true,
      role: 'home',
      adminPort: config.admin.http.port,
      adminBind: config.admin.http.bind,
    }, {
      headers: {
        'Set-Cookie': buildSetupCookie(
          request,
          token,
          Math.floor((session.expiresAtMs - session.createdAtMs) / 1000),
        ),
      },
    });
    // A restart skips Setup only after both the admin and their session
    // are durable. A retry before publication reuses the verified account.
    publishInitialConfig(setup.targetPath, validated.text);
    return { app, response };
  } catch (error) {
    try {
      await closeApp();
    } finally {
      discard();
    }
    throw error;
  }
}
