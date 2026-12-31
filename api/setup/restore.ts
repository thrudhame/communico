import { createHash, timingSafeEqual } from 'node:crypto';
import { basename, dirname, join, resolve } from '@std/path';
import {
  b2BucketResponse,
  destinationTarget,
} from '#root/api/admin-http/routes-backups.ts';
import { AdminHttpError, adminHttpError } from '#root/api/admin-http/errors.ts';
import { readAdminBody } from '#root/api/admin-http/input.ts';
import type { App } from '#engine/app.ts';
import {
  type BackupRecoveryPreview,
  inspectBackupDestination,
  type RecoveryReadOptions,
  runReplacementRestore,
} from '#engine/backup/automated/recovery.ts';
import {
  parseRecoveryKit,
  type RecoveryKit,
} from '#engine/backup/automated/kit.ts';
import {
  BackupStateStore,
  createDestinationAdapter,
  type DestinationTarget,
} from '#engine/backup/automated/state.ts';
import type { Config } from '#engine/config.ts';
import { stageInitialBootConfig } from '#engine/config.ts';
import { splitId } from '#engine/ids.ts';
import { publishInitialConfig, validateInitialConfig } from './config-init.ts';
import {
  setupDomain,
  setupHttpsUrl,
  setupInputError,
  setupText,
} from './input.ts';
import { validateHomeListeners } from './listeners.ts';
import type { InitialSetup } from './state.ts';

type Body = Record<string, unknown>;
type RestoreApp = App;

export type SetupRestoreDependencies = {
  b2Fetch?: typeof fetch;
  inspect: (
    options: RecoveryReadOptions,
  ) => Promise<BackupRecoveryPreview>;
  replacement: typeof runReplacementRestore;
  openApp: () => Promise<RestoreApp>;
  closeApp: () => Promise<void>;
  clearAdminSessions: (app: RestoreApp) => Promise<void>;
};

export type SetupRestoreContext = {
  setup: InitialSetup;
  config: Config;
  env: Record<string, string>;
  setupAddress: { hostname: string; port: number };
  recoveryBootstrapCode: string;
  protectedRoots?: readonly string[];
  dependencies?: Partial<SetupRestoreDependencies>;
  onRestored?: (app: App) => void;
};

export type SetupRestoreInspection = {
  preview: BackupRecoveryPreview;
  availablePoints: string[];
  storeDir: string;
};

export type SetupRestoreResult = {
  role: 'home';
  serverName: string;
  adminPort: number;
  pointId: string;
  restoredManagedHttpsKeys: boolean;
  reportPath: string;
};

const maximumBodyBytes = 64 * 1024;
const secretField =
  /(?:identity|password|passphrase|privatekey|secret|token|accesskey|username|recoverycode)/i;

function dependencies(context: SetupRestoreContext): SetupRestoreDependencies {
  return {
    inspect: context.dependencies?.inspect ?? inspectBackupDestination,
    replacement: context.dependencies?.replacement ?? runReplacementRestore,
    openApp: context.dependencies?.openApp ?? (async () => {
      const { openApp } = await import('#engine/app.ts');
      return await openApp();
    }),
    closeApp: context.dependencies?.closeApp ?? (async () => {
      const { closeApp } = await import('#engine/app.ts');
      await closeApp();
    }),
    clearAdminSessions: context.dependencies?.clearAdminSessions ??
      (async (app) => {
        const { clearRestoredAdminSessions } = await import(
          '#engine/admin/sessions.ts'
        );
        await clearRestoredAdminSessions(app.server);
      }),
  };
}

function loopbackAddress(address: unknown): boolean {
  if (
    address === null || typeof address !== 'object' ||
    !('transport' in address) || address.transport !== 'tcp' ||
    !('hostname' in address) || typeof address.hostname !== 'string'
  ) return false;
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(
    address.hostname.toLowerCase(),
  );
}

export function isTrustedSetupPeer(
  request: Request,
  info?: Deno.ServeHandlerInfo,
): boolean {
  let protocol: string;
  try {
    protocol = new URL(request.url).protocol;
  } catch {
    return false;
  }
  return protocol === 'https:' || loopbackAddress(info?.remoteAddr);
}

function constantTimeCodeEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left).digest();
  const b = createHash('sha256').update(right).digest();
  return timingSafeEqual(a, b);
}

function optionalPointId(body: Body): string | undefined {
  if (body.pointId === undefined) return undefined;
  if (typeof body.pointId !== 'string' || body.pointId.length === 0) {
    throw setupInputError('pointId must be a nonempty string');
  }
  return body.pointId;
}

async function recoveryKit(body: Body): Promise<RecoveryKit> {
  if (
    body.kit === null || typeof body.kit !== 'object' || Array.isArray(body.kit)
  ) {
    throw new AdminHttpError(
      400,
      'invalid_recovery_kit',
      'The recovery kit is invalid',
    );
  }
  try {
    return await parseRecoveryKit(JSON.stringify(body.kit));
  } catch {
    throw new AdminHttpError(
      400,
      'invalid_recovery_kit',
      'The recovery kit is invalid',
    );
  }
}

function restoreAdapter(
  context: SetupRestoreContext,
  target: DestinationTarget,
) {
  return createDestinationAdapter(
    target,
    context.protectedRoots ??
      [context.config.store.dir, context.config.media.root],
  );
}

function readOptions(
  context: SetupRestoreContext,
  target: DestinationTarget,
  kit: RecoveryKit,
  pointId: string | undefined,
): RecoveryReadOptions {
  return {
    adapter: restoreAdapter(context, target),
    kit,
    ...(pointId === undefined ? {} : { pointId }),
  };
}

export async function inspectSetupRestore(
  body: Body,
  context: SetupRestoreContext,
): Promise<SetupRestoreInspection> {
  const target = destinationTarget(body.target);
  const kit = await recoveryKit(body);
  const options = readOptions(context, target, kit, optionalPointId(body));
  const preview = await dependencies(context).inspect(options);
  return {
    preview,
    availablePoints: await options.adapter.listCommits(),
    storeDir: context.config.store.dir,
  };
}

function requiredBoolean(body: Body, field: string): boolean {
  if (body[field] !== true) {
    throw setupInputError(`${field} must be true`);
  }
  return true;
}

function restoreManagedHttpsKeys(body: Body): boolean {
  if (body.restoreManagedHttpsKeys === undefined) return false;
  if (typeof body.restoreManagedHttpsKeys !== 'boolean') {
    throw setupInputError('restoreManagedHttpsKeys must be a boolean');
  }
  return body.restoreManagedHttpsKeys;
}

function restoredAdminUsers(body: Body, serverName: string): string[] {
  if (body.adminUsers === undefined) return [];
  if (
    !Array.isArray(body.adminUsers) ||
    body.adminUsers.some((value) => typeof value !== 'string')
  ) {
    throw setupInputError(
      'adminUsers must be a list of restored Matrix user IDs',
    );
  }
  const users = body.adminUsers.map((value) => value.trim());
  if (new Set(users).size !== users.length) {
    throw setupInputError('adminUsers must not contain duplicates');
  }
  for (const userId of users) {
    try {
      const identity = splitId(userId);
      if (
        userId.startsWith('@') && identity.localpart &&
        identity.server === serverName
      ) continue;
    } catch {
      // The common validation error below deliberately omits the supplied ID.
    }
    throw setupInputError(
      'adminUsers must contain local Matrix user IDs for the restored server',
    );
  }
  return users;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return false;
  }
}

async function removeOwned(path: string): Promise<void> {
  try {
    await Deno.remove(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

async function hasBackupAnchor(stateDir: string): Promise<boolean> {
  const statePath = join(stateDir, 'state.json');
  if (!await pathExists(statePath)) return false;
  const stat = await Deno.lstat(statePath);
  if (stat.isSymlink || !stat.isFile) {
    throw new Error('automated backup state.json must be a regular file');
  }
  return (await BackupStateStore.open(stateDir)).state.anchor !== null;
}

async function syncDirectory(path: string): Promise<void> {
  using directory = await Deno.open(path, { read: true });
  await directory.sync();
}

async function installRestoredStore(
  restoredRoot: string,
  storeDir: string,
  reportPath: string,
): Promise<{ reportPath: string; rollback: () => Promise<void> }> {
  const parent = dirname(storeDir);
  const id = crypto.randomUUID();
  const ready = join(
    parent,
    '.' + basename(storeDir) + '.setup-' + id + '.ready',
  );
  const retainedParent = join(parent, 'setup-restore-retained');
  const previous = join(
    retainedParent,
    basename(storeDir) + '.before-' + id,
  );
  await Deno.mkdir(retainedParent, { recursive: true, mode: 0o700 });
  const prefixed = await pathExists(join(restoredRoot, 'store'));
  let previousMoved = false;
  let promoted = false;
  try {
    if (prefixed) {
      await Deno.rename(join(restoredRoot, 'store'), ready);
      const reports = join(restoredRoot, 'recovery-reports');
      if (await pathExists(reports)) {
        await Deno.rename(reports, join(ready, 'recovery-reports'));
      }
    } else {
      await Deno.rename(restoredRoot, ready);
    }
    if (await pathExists(storeDir)) {
      const stat = await Deno.lstat(storeDir);
      if (stat.isSymlink || !stat.isDirectory) {
        throw new Error('setup restore target must be a real directory');
      }
      await Deno.rename(storeDir, previous);
      previousMoved = true;
    }
    await Deno.rename(ready, storeDir);
    promoted = true;
    await removeOwned(restoredRoot);
    await syncDirectory(parent);
  } catch (error) {
    if (promoted) await Deno.rename(storeDir, ready).catch(() => {});
    if (previousMoved && await pathExists(previous)) {
      await Deno.rename(previous, storeDir).catch(() => {});
    }
    await removeOwned(ready);
    await removeOwned(restoredRoot);
    throw error;
  }
  return {
    reportPath: join(storeDir, 'recovery-reports', basename(reportPath)),
    rollback: async () => {
      if (await pathExists(storeDir)) await Deno.rename(storeDir, ready);
      if (previousMoved && await pathExists(previous)) {
        await Deno.rename(previous, storeDir);
      }
      await removeOwned(ready);
      await removeOwned(restoredRoot);
      await syncDirectory(parent);
    },
  };
}

function assertLocalAdminUserIds(
  users: readonly string[],
  serverName: string,
): void {
  for (const userId of users) {
    try {
      const identity = splitId(userId);
      if (
        userId.startsWith('@') && identity.localpart &&
        identity.server === serverName
      ) continue;
    } catch {
      // The common validation error below deliberately omits the supplied ID.
    }
    throw setupInputError(
      'adminUsers must contain local Matrix user IDs for the restored server',
    );
  }
}

async function validateRestoredAdmins(
  app: RestoreApp,
  users: readonly string[],
  serverName: string,
): Promise<void> {
  assertLocalAdminUserIds(users, serverName);
  for (const userId of users) {
    const { localpart } = splitId(userId);
    const profile = await app.tenant.tx(
      (tx) => tx.users.byLocalpart(localpart),
      { readOnly: true },
    );
    if (!profile || profile.deactivated) {
      throw new AdminHttpError(
        400,
        'invalid_admin_users',
        `Every restored admin must be an active account on ${serverName}`,
      );
    }
  }
}

export async function applySetupRestore(
  body: Body,
  context: SetupRestoreContext,
): Promise<{ app: RestoreApp; result: SetupRestoreResult }> {
  requiredBoolean(body, 'replace');
  requiredBoolean(body, 'oldServerFenced');
  const serverName = setupDomain(body.serverName);
  const clientUrl = setupHttpsUrl(body.publicUrl, 'Public Matrix URL');
  const adminBind = setupText(body.adminBind, 'Admin UI bind');
  const adminPort = body.adminPort;
  const mediaCacheBytes = body.mediaCacheBytes;
  if (
    typeof adminPort !== 'number' || !Number.isInteger(adminPort) ||
    adminPort < 1 || adminPort > 65535
  ) throw setupInputError('Admin UI port must be between 1 and 65535');
  if (
    typeof mediaCacheBytes !== 'number' ||
    !Number.isSafeInteger(mediaCacheBytes) || mediaCacheBytes < 0 ||
    typeof body.federationEnabled !== 'boolean' ||
    typeof body.allowUnencryptedCreation !== 'boolean'
  ) throw setupInputError('Invalid essential settings');
  const adminUsers = restoredAdminUsers(body, serverName);
  const restoreKeys = restoreManagedHttpsKeys(body);
  const target = destinationTarget(body.target);
  const kit = await recoveryKit(body);
  const pointId = optionalPointId(body);
  const validated = validateInitialConfig(
    context.setup.targetPath,
    context.setup.defaultsPath,
    {
      server: { role: 'home', name: serverName },
      wellknown: {
        client: clientUrl.pathname === '/' ? clientUrl.origin : clientUrl.href,
      },
      admin: { users: adminUsers, http: { bind: adminBind, port: adminPort } },
      media: { cache: { maxbytes: mediaCacheBytes } },
      encryption: {
        allowunencryptedcreation: body.allowUnencryptedCreation,
      },
      federation: { enabled: body.federationEnabled },
    },
    context.env,
  );
  validateHomeListeners(validated.config, context.setupAddress);

  const deps = dependencies(context);
  const options = readOptions(context, target, kit, pointId);
  const preview = await deps.inspect(options);
  if (preview.role !== 'home') {
    throw new AdminHttpError(
      400,
      'unsupported_restore_role',
      'Only Home server backups can be restored through Initial Setup; use the CLI for Facade recovery.',
    );
  }
  if (preview.includesManagedHttpsKeys && !restoreKeys) {
    throw new AdminHttpError(
      400,
      'managed_https_opt_in_required',
      'Managed HTTPS private keys require explicit opt-in before restore.',
    );
  }

  const storeDir = resolve(validated.config.store.dir);
  if (storeDir === dirname(storeDir)) {
    throw new Error('setup restore target must not be a filesystem root');
  }
  const restoredRoot = join(
    dirname(storeDir),
    '.setup-restore-' + crypto.randomUUID(),
  );
  const stateDir = join(dirname(storeDir), 'automated-backups');
  const report = await deps.replacement({
    ...options,
    pointId: preview.pointId,
    targetDir: restoredRoot,
    retentionDir: join(dirname(storeDir), 'setup-restore-retained'),
    ...(await hasBackupAnchor(stateDir) ? { stateDir } : {}),
    replace: true,
    oldServerFenced: true,
    restoreManagedHttpsKeys: restoreKeys,
  });
  const installed = await installRestoredStore(
    restoredRoot,
    storeDir,
    report.reportPath,
  );
  const discard = stageInitialBootConfig({
    defaultsPath: context.setup.defaultsPath,
    configPath: context.setup.targetPath,
    env: context.env,
  }, validated);
  let app: RestoreApp | undefined;
  let published = false;
  try {
    await Deno.mkdir(validated.config.media.root, { recursive: true });
    app = await deps.openApp();
    await deps.clearAdminSessions(app);
    await validateRestoredAdmins(app, validated.config.admin.users, serverName);
    publishInitialConfig(context.setup.targetPath, validated.text);
    published = true;
    return {
      app,
      result: {
        role: 'home',
        serverName,
        adminPort: validated.config.admin.http.port,
        pointId: preview.pointId,
        restoredManagedHttpsKeys: report.restoredManagedHttpsKeys,
        reportPath: installed.reportPath,
      },
    };
  } catch (error) {
    try {
      await deps.closeApp();
    } finally {
      discard();
      if (!published) await installed.rollback();
    }
    throw error;
  }
}

function collectSecrets(value: unknown, secrets: string[], key = ''): void {
  if (typeof value === 'string') {
    if (secretField.test(key) && value.length > 0) secrets.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectSecrets(entry, secrets, key);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [childKey, entry] of Object.entries(value)) {
      collectSecrets(entry, secrets, childKey);
    }
  }
}

function redactText(text: string, secrets: readonly string[]): string {
  let safe = text;
  for (const secret of new Set(secrets.filter((value) => value.length > 0))) {
    safe = safe.split(secret).join('[redacted]');
  }
  return safe.replace(/AGE-SECRET-KEY-[A-Za-z0-9]+/g, '[redacted]');
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactText(value, secrets);
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, secrets));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map((
        [key, entry],
      ) => [key, redactValue(entry, secrets)]),
    );
  }
  return value;
}

function safeRestoreError(
  error: unknown,
  secrets: readonly string[],
): AdminHttpError {
  if (error instanceof AdminHttpError) {
    return new AdminHttpError(
      error.status,
      error.code,
      redactText(error.message, secrets),
      error.details === undefined
        ? undefined
        : redactValue(error.details, secrets) as Record<string, unknown>,
    );
  }
  return new AdminHttpError(
    400,
    'invalid_restore_request',
    redactText(error instanceof Error ? error.message : String(error), secrets),
  );
}

export async function handleSetupRestoreRequest(
  request: Request,
  info: Deno.ServeHandlerInfo | undefined,
  context: SetupRestoreContext,
): Promise<Response> {
  let body: Body = {};
  const secrets = [context.recoveryBootstrapCode];
  try {
    if (!isTrustedSetupPeer(request, info)) {
      throw new AdminHttpError(
        403,
        'trusted_transport_required',
        'This operation requires HTTPS or loopback HTTP. Use an SSH loopback forward (ssh -L local-port:127.0.0.1:remote-port user@server) or HTTPS; plain LAN HTTP is not allowed.',
      );
    }
    const presented = request.headers.get('X-Communico-Recovery-Code');
    if (
      presented === null ||
      !constantTimeCodeEqual(presented, context.recoveryBootstrapCode)
    ) {
      throw new AdminHttpError(
        401,
        'recovery_code_invalid',
        'The console recovery code is missing or invalid',
      );
    }
    const pathname = new URL(request.url).pathname;
    if (pathname.endsWith('/restore/b2/buckets')) {
      return await b2BucketResponse(
        request,
        'recovery',
        context.dependencies?.b2Fetch,
      );
    }
    const inspect = pathname.endsWith('/restore/inspect');
    body = await readAdminBody(
      request,
      inspect ? ['target', 'kit', 'pointId'] : [
        'target',
        'kit',
        'pointId',
        'replace',
        'oldServerFenced',
        'serverName',
        'publicUrl',
        'adminBind',
        'adminPort',
        'mediaCacheBytes',
        'federationEnabled',
        'allowUnencryptedCreation',
        'restoreManagedHttpsKeys',
        'adminUsers',
      ],
      maximumBodyBytes,
    );
    collectSecrets(body, secrets);
    if (inspect) return Response.json(await inspectSetupRestore(body, context));
    const outcome = await applySetupRestore(body, context);
    context.onRestored?.(outcome.app);
    return Response.json(outcome.result);
  } catch (error) {
    return adminHttpError(request, safeRestoreError(error, secrets));
  }
}
