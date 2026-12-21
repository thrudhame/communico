import { buildSetupCookie } from '#root/api/admin-http/auth.ts';
import { readAdminBody } from '#root/api/admin-http/input.ts';
import { AdminHttpError } from '#engine/admin/errors.ts';
import { createAdminSession } from '#engine/admin/sessions.ts';
import { createAdminUser } from '#engine/admin/users.ts';
import { closeApp, openApp } from '#engine/app.ts';
import { type Config, stageInitialBootConfig } from '#engine/config.ts';
import { checkLocalpart, verifyUserPassword } from '#engine/tenant/users.ts';
import {
  setupDomain,
  setupHttpsUrl,
  setupInputError,
  setupText,
} from './input.ts';
import { publishInitialConfig, validateInitialConfig } from './config-init.ts';
import type { InitialSetup } from './state.ts';

function bindsOverlap(left: string, right: string): boolean {
  const a = left.toLowerCase().replace(/^\[|\]$/g, '');
  const b = right.toLowerCase().replace(/^\[|\]$/g, '');
  return a === b || a === '0.0.0.0' || a === '::' ||
    b === '0.0.0.0' || b === '::';
}

function validateHomeListeners(
  { admin, federation, server }: Config,
  userId: string,
  setupAddress: { hostname: string; port: number },
) {
  if (!admin.users.includes(userId) || !admin.http.bind || !admin.http.port) {
    throw setupInputError(
      'Environment settings prevent signing in as the first admin',
    );
  }
  if (
    admin.http.port === server.port ||
    (federation.enabled && (
      federation.port === admin.http.port || federation.port === server.port
    ))
  ) {
    throw setupInputError(
      'Matrix, federation and Admin UI must use different ports',
    );
  }
  try {
    Deno.listen({ hostname: admin.http.bind, port: admin.http.port }).close();
  } catch (error) {
    // Only the temporary listener's address can be reused after it drains.
    if (
      !(error instanceof Deno.errors.AddrInUse &&
        admin.http.port === setupAddress.port &&
        bindsOverlap(admin.http.bind, setupAddress.hostname))
    ) throw setupInputError('Cannot listen on that Admin UI address and port');
  }
  if (federation.enabled) {
    try {
      Deno.statSync(federation.cert);
      Deno.statSync(federation.key);
    } catch {
      throw setupInputError(
        'Configure the federation TLS certificate and key, or leave federation off',
      );
    }
  }
}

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
  validateHomeListeners(config, userId, setupAddress);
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
