import { Encrypter } from '@age/age-encryption';
import type { AdminEventBus } from '#engine/admin/events.ts';
import type { App } from '#engine/app.ts';
import {
  B2DiscoveryError,
  discoverB2Buckets,
} from '#engine/backup/automated/b2-discovery.ts';
import { parseRecoveryKit } from '#engine/backup/automated/kit.ts';
import type { NotificationChannel } from '#engine/backup/automated/notifications.ts';
import {
  type RetentionPolicy,
  validateRetentionPolicy,
} from '#engine/backup/automated/retention-policy.ts';
import {
  type AddDestinationInput,
  type AutomatedBackupRuntime,
  BACKUP_RUN_REQUEST_CANCELLED,
  BACKUP_RUNTIME_SHUTTING_DOWN,
  type RunDestinationOptions,
  type UpdateDestinationInput,
  WriterVerificationError,
} from '#engine/backup/automated/runtime.ts';
import {
  type DestinationSchedule,
  MAX_INTERVAL_MINUTES,
  validateSchedule,
} from '#engine/backup/automated/schedule.ts';
import {
  type DestinationTarget,
  redactDestination,
} from '#engine/backup/automated/state.ts';
import { AdminHttpError } from './errors.ts';
import { decodePathPart, readAdminBody } from './input.ts';

type Body = Record<string, unknown>;

type BackupDependencies = {
  events: AdminEventBus;
  backups?: AutomatedBackupRuntime;
  b2Fetch?: typeof fetch;
  now?: () => number;
};

type NotificationInput = {
  channels?: NotificationChannel[];
  heartbeat?: { url: string; bearerToken?: string } | null;
  staleAfterMs?: number;
};

const API = '/api/v1/backups';
const privateIdentity = /AGE-SECRET-KEY-/;

export async function backupRoutes(
  app: App,
  deps: BackupDependencies,
  request: Request,
  pathname: string,
  address: string,
): Promise<Response | null> {
  const runtime = deps.backups;
  if (
    !runtime || (pathname !== API && !pathname.startsWith(API + '/'))
  ) return null;

  async function perform<T>(
    mutation: boolean,
    operation: () => Promise<T>,
  ): Promise<T> {
    const result = await backupCall(operation);
    if (mutation) deps.events.emit('backups');
    return result;
  }

  const route = `${request.method} ${pathname}`;
  if (route === `POST ${API}/b2/buckets`) {
    requireTrustedTransport(request, address);
    return await b2BucketResponse(request, 'backup', deps.b2Fetch);
  }
  if (route === `GET ${API}/status`) {
    return json(
      await perform(false, () => Promise.resolve(runtime.getStatus())),
    );
  }
  if (route === `PUT ${API}/options`) {
    const body = await readBackupBody(request, ['includeManagedHttpsKeys']);
    const includeManagedHttpsKeys = boolean(
      body.includeManagedHttpsKeys,
      'includeManagedHttpsKeys',
    );
    await perform(
      true,
      () => runtime.updateBackupOptions({ includeManagedHttpsKeys }),
    );
    return json({ includeManagedHttpsKeys });
  }
  if (
    route === `POST ${API}/kit/challenge` ||
    route === `POST ${API}/kit/rotate`
  ) {
    requireTrustedTransport(request, address);
    const body = await readBackupBody(request, ['recipient']);
    const recipient = requiredText(body.recipient, 'recipient');
    validatePublicRecipient(recipient);
    const setup = await perform(
      true,
      () =>
        route.endsWith('/rotate')
          ? runtime.rotateRecoveryKit({
            installationId: app.tenant.serverName,
            role: 'home',
            recipient,
          })
          : runtime.beginKitSetup({
            installationId: app.tenant.serverName,
            role: 'home',
            recipient,
          }),
    );
    return json({
      challengeId: setup.challengeId,
      encryptedChallenge: setup.challenge,
      checklist: setup.checklist,
    });
  }
  if (route === `POST ${API}/kit/confirm`) {
    const body = await readBackupBody(request, ['challengeId', 'response']);
    await perform(true, () =>
      runtime.confirmKitChallenge(
        requiredText(body.challengeId, 'challengeId'),
        requiredText(body.response, 'response'),
      ));
    return json({ result: null });
  }
  if (route === `GET ${API}/kit/checklist`) {
    const anchor = runtime.getStatus().anchor;
    return json({
      checklist: anchor === null ? null : {
        format: 1,
        installationId: anchor.installationId,
        role: anchor.role,
        recipient: anchor.recipient,
        recipientFingerprint: anchor.recipientFingerprint,
        writerKeyId: anchor.writerKeyId,
        writerPublicKeyB64: anchor.writerPublicKeyB64,
        createdAt: anchor.createdAt,
      },
    });
  }
  if (route === `POST ${API}/destinations`) {
    const body = await readBackupBody(request, [
      'id',
      'name',
      'target',
      'schedule',
      'retention',
      'enabled',
      'verifyWriter',
    ]);
    const destination = await perform(
      true,
      () => runtime.addDestination(addDestinationInput(body)),
    );
    return json({
      destination: redactDestination(destination, (deps.now ?? Date.now)()),
    }, 201);
  }
  if (route === `PUT ${API}/notifications`) {
    const body = await readBackupBody(request, [
      'channels',
      'heartbeat',
      'staleAfterMs',
    ]);
    const input = notificationInput(body);
    if (
      !runtime.hasMatrixNotificationSink &&
      input.channels?.some((channel) => channel.kind === 'matrix')
    ) {
      invalidBody('Matrix notification sink is not configured on this server');
    }
    await perform(true, () => runtime.updateNotifications(input));
    return json({ result: null });
  }
  if (route === `POST ${API}/notifications/test`) {
    const body = await readBackupBody(request, ['destinationId']);
    const deliveries = await perform(
      false,
      () =>
        runtime.sendTestNotification(
          requiredText(body.destinationId, 'destinationId'),
        ),
    );
    return json({ deliveries });
  }

  const match = /^\/api\/v1\/backups\/destinations\/([^/]+)(?:\/(.*))?$/.exec(
    pathname,
  );
  if (!match) return null;
  const id = decodePathPart(match[1]);
  const action = match[2] ?? '';

  if (request.method === 'PATCH' && action === '') {
    const body = await readBackupBody(request, [
      'name',
      'enabled',
      'target',
      'schedule',
      'retention',
      'verifyWriter',
    ]);
    const destination = await perform(
      true,
      () => runtime.updateDestination(id, updateDestinationInput(body)),
    );
    return json({
      destination: redactDestination(destination, (deps.now ?? Date.now)()),
    });
  }
  if (request.method === 'DELETE' && action === '') {
    await readBackupBody(request, []);
    await perform(true, () => runtime.removeDestination(id));
    return new Response(null, { status: 204 });
  }
  if (request.method === 'POST' && action === 'test-readonly') {
    await readBackupBody(request, []);
    const report = await perform(
      false,
      () => runtime.testDestinationReadOnly(id),
    );
    return json({ report });
  }
  if (request.method === 'POST' && action === 'test-writer') {
    await readBackupBody(request, []);
    const report = await perform(
      false,
      () => runtime.testDestinationWriter(id),
    );
    return json({ report });
  }
  if (request.method === 'POST' && action === 'run') {
    const body = await readBackupBody(request, [
      'kind',
      'label',
      'maintenanceLinkId',
    ]);
    const job = await perform(
      true,
      () =>
        runtime.runDestinationNow(id, {
          ...runOptions(body),
          signal: request.signal,
        }),
    );
    return json({ job });
  }
  if (request.method === 'POST' && action === 'pause') {
    await readBackupBody(request, []);
    await perform(true, () => runtime.pauseDestination(id));
    return json({ result: null });
  }
  if (request.method === 'POST' && action === 'resume') {
    await readBackupBody(request, []);
    await perform(true, () => runtime.resumeDestination(id));
    return json({ result: null });
  }
  if (request.method === 'POST' && action === 'cancel') {
    await readBackupBody(request, []);
    const cancelled = await perform(false, () => runtime.cancelRun(id));
    if (cancelled) deps.events.emit('backups');
    return json({ cancelled });
  }
  if (request.method === 'POST' && action === 'scrub') {
    const body = await readBackupBody(request, ['pointId']);
    const pointId = optionalText(body.pointId, 'pointId');
    const scrub = await perform(
      true,
      () => runtime.scrubDestination(id, pointId),
    );
    return json({ scrub });
  }
  if (request.method === 'POST' && action === 'drill') {
    requireTrustedTransport(request, address);
    const body = await readBackupBody(request, ['pointId', 'kit'], true);
    const pointId = requiredText(body.pointId, 'pointId');
    const kitText = requiredText(body.kit, 'kit');
    let kit: Awaited<ReturnType<typeof parseRecoveryKit>>;
    try {
      kit = await parseRecoveryKit(kitText);
    } catch {
      throw new AdminHttpError(
        400,
        'invalid_recovery_kit',
        'The recovery kit is invalid',
      );
    }
    body.kit = '';
    const drill = await perform(
      true,
      () => runtime.drillDestination(id, pointId, kit),
    );
    return json({ drill });
  }
  if (request.method === 'POST' && action === 'erase') {
    const body = await readBackupBody(request, ['confirmId']);
    await perform(
      true,
      () =>
        runtime.eraseDestinationRepository(
          id,
          requiredText(body.confirmId, 'confirmId'),
        ),
    );
    return json({ result: null });
  }
  if (request.method === 'GET' && action === 'points') {
    const retentionPreview = await perform(
      false,
      () => runtime.previewRetention(id),
    );
    return json({
      points: runtime.store.state.catalog.filter((point) =>
        point.destinationId === id
      ),
      retentionPreview,
    });
  }
  if (request.method === 'POST' && action === 'compare') {
    const body = await readBackupBody(request, ['olderId', 'newerId']);
    const comparison = await perform(
      false,
      () =>
        Promise.resolve(runtime.comparePoints(
          id,
          requiredText(body.olderId, 'olderId'),
          requiredText(body.newerId, 'newerId'),
        )),
    );
    return json({ comparison });
  }
  const point = /^points\/([^/]+)\/(pin|unpin)$/.exec(action);
  if (request.method === 'POST' && point) {
    await readBackupBody(request, []);
    await perform(
      true,
      () =>
        runtime.setPointPinned(
          id,
          decodePathPart(point[1]),
          point[2] === 'pin',
        ),
    );
    return json({ result: null });
  }
  return null;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

export async function b2BucketResponse(
  request: Request,
  mode: 'backup' | 'recovery',
  fetcher?: typeof fetch,
): Promise<Response> {
  const body = await readAdminBody(request, [
    'applicationKeyId',
    'applicationKey',
  ], 64 * 1024);
  if (containsRecoveryIdentity(body)) {
    invalidBody('Expected B2 application credentials');
  }
  const credentials = {
    applicationKeyId: requiredText(body.applicationKeyId, 'applicationKeyId'),
    applicationKey: requiredText(body.applicationKey, 'applicationKey'),
  };
  try {
    return json(await discoverB2Buckets(credentials, mode, fetcher));
  } catch (error) {
    throw new AdminHttpError(
      400,
      'b2_discovery_failed',
      error instanceof B2DiscoveryError
        ? error.message
        : 'Could not query B2. Retry bucket discovery.',
    );
  }
}

function validatePublicRecipient(recipient: string): void {
  try {
    if (!recipient.startsWith('age1')) {
      throw new Error('public recipient required');
    }
    new Encrypter().addRecipient(recipient);
  } catch {
    invalidBody('recipient must be a valid public age1... recipient');
  }
}

function requireTrustedTransport(request: Request, address: string): void {
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
  if (new URL(request.url).protocol === 'https:' || loopback) return;
  throw new AdminHttpError(
    403,
    'trusted_transport_required',
    'This operation requires HTTPS or loopback HTTP. Use an SSH loopback forward (ssh -L local-port:127.0.0.1:remote-port user@server) or HTTPS; plain LAN HTTP is not allowed.',
  );
}

async function readBackupBody(
  request: Request,
  fields: readonly string[],
  allowRecoveryIdentity = false,
): Promise<Body> {
  const body = await readAdminBody(request, fields);
  if (!allowRecoveryIdentity && containsRecoveryIdentity(body)) {
    throw new AdminHttpError(
      400,
      'recovery_identity_not_allowed',
      'Private recovery identities are accepted only by the transient practice restore drill',
    );
  }
  return body;
}

function containsRecoveryIdentity(value: unknown): boolean {
  if (typeof value === 'string') return privateIdentity.test(value);
  if (Array.isArray(value)) return value.some(containsRecoveryIdentity);
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([key, entry]) =>
      key === 'identity' || privateIdentity.test(key) ||
      containsRecoveryIdentity(entry)
    );
  }
  return false;
}

async function backupCall<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AdminHttpError) throw error;
    if (error instanceof WriterVerificationError) {
      throw new AdminHttpError(
        400,
        'writer_verification_failed',
        error.message,
      );
    }
    const message = error instanceof Error ? error.message : '';
    if (message === BACKUP_RUNTIME_SHUTTING_DOWN) {
      throw new AdminHttpError(
        503,
        'unavailable',
        BACKUP_RUNTIME_SHUTTING_DOWN,
      );
    }
    if (message === BACKUP_RUN_REQUEST_CANCELLED) {
      throw new AdminHttpError(503, 'unavailable', message);
    }
    if (/unknown backup (?:destination|catalog point)/.test(message)) {
      throw new AdminHttpError(
        404,
        'not_found',
        'Backup destination or catalog point not found',
      );
    }
    if (/backup destination already exists/.test(message)) {
      throw new AdminHttpError(
        409,
        'destination_exists',
        'Backup destination already exists',
      );
    }
    if (/retained catalog points/.test(message)) {
      throw new AdminHttpError(
        409,
        'destination_exists',
        'Backup destination ID has retained catalog points; use a clean destination ID',
      );
    }
    if (/recovery kit is not active/.test(message)) {
      throw new AdminHttpError(
        409,
        'kit_not_active',
        'Complete recovery kit setup or rotation first',
      );
    }
    if (/already active|rotateRecoveryKit/.test(message)) {
      throw new AdminHttpError(
        409,
        'kit_already_active',
        'Recovery kit is already active; use rotation to replace it',
      );
    }
    if (
      /unknown or expired recovery kit challenge|challenge response/.test(
        message,
      )
    ) {
      throw new AdminHttpError(
        400,
        'invalid_challenge',
        'Recovery kit challenge verification failed',
      );
    }
    if (/erase confirmation/.test(message)) {
      throw new AdminHttpError(
        400,
        'invalid_confirmation',
        'confirmId must exactly match the destination ID',
      );
    }
    if (
      /invalid|required|must|overlap|duplicate|unsupported|time zone|wall time|weekday|private identity|recipient|cannot atomically|expected mount device/i
        .test(message)
    ) {
      throw new AdminHttpError(
        400,
        'invalid_backup_request',
        'Invalid backup configuration or request',
      );
    }
    throw error;
  }
}

function invalidBody(message: string): never {
  throw new AdminHttpError(400, 'invalid_body', message);
}

function object(value: unknown, field: string): Body {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalidBody(`${field} must be an object`);
  }
  return value as Body;
}

function fields(value: Body, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    invalidBody('Unknown field in nested JSON object');
  }
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    invalidBody(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalText(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requiredText(value, field);
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') invalidBody(`${field} must be a boolean`);
  return value;
}

function integer(value: unknown, field: string, min = 0): number {
  if (
    typeof value !== 'number' || !Number.isSafeInteger(value) || value < min
  ) {
    invalidBody(`${field} must be an integer of at least ${min}`);
  }
  return value;
}

function verifyWriterFlag(body: Body): true | undefined {
  if (body.verifyWriter === undefined) return undefined;
  if (body.verifyWriter !== true) {
    invalidBody('verifyWriter must be true when supplied');
  }
  return true;
}

function addDestinationInput(body: Body): AddDestinationInput {
  return {
    verifyWriter: verifyWriterFlag(body),
    id: optionalText(body.id, 'id'),
    name: requiredText(body.name, 'name'),
    target: destinationTarget(body.target),
    schedule: destinationSchedule(body.schedule),
    retention: retentionPolicy(body.retention),
    enabled: body.enabled === undefined
      ? undefined
      : boolean(body.enabled, 'enabled'),
  };
}

function updateDestinationInput(body: Body): UpdateDestinationInput {
  if (!Object.keys(body).some((key) => key !== 'verifyWriter')) {
    invalidBody('At least one destination field is required');
  }
  return {
    verifyWriter: verifyWriterFlag(body),
    name: optionalText(body.name, 'name'),
    enabled: body.enabled === undefined
      ? undefined
      : boolean(body.enabled, 'enabled'),
    target: body.target === undefined
      ? undefined
      : destinationTarget(body.target),
    schedule: body.schedule === undefined
      ? undefined
      : destinationSchedule(body.schedule),
    retention: body.retention === undefined
      ? undefined
      : retentionPolicy(body.retention),
  };
}

export function destinationTarget(value: unknown): DestinationTarget {
  const target = object(value, 'target');
  const kind = requiredText(target.kind, 'target.kind');
  if (kind === 'local' || kind === 'smb' || kind === 'nfs') {
    fields(target, [
      'kind',
      'root',
      'expectedDev',
      'mountLabel',
      'sameMachineWarning',
    ]);
    const expectedDev = target.expectedDev === undefined ||
        target.expectedDev === null
      ? null
      : integer(target.expectedDev, 'target.expectedDev');
    return {
      kind,
      root: requiredText(target.root, 'target.root'),
      expectedDev,
      mountLabel: optionalText(target.mountLabel, 'target.mountLabel'),
      sameMachineWarning: target.sameMachineWarning === undefined
        ? false
        : boolean(target.sameMachineWarning, 'target.sameMachineWarning'),
    };
  }
  fields(target, ['kind', 'config']);
  const config = object(target.config, 'target.config');
  if (kind === 's3') {
    fields(config, [
      'id',
      'endpoint',
      'bucket',
      'region',
      'prefix',
      'accessKeyId',
      'secretAccessKey',
      'sessionToken',
      'pathStyle',
    ]);
    for (
      const field of [
        'endpoint',
        'bucket',
        'region',
        'accessKeyId',
        'secretAccessKey',
      ]
    ) requiredText(config[field], `target.config.${field}`);
    for (const field of ['id', 'prefix', 'sessionToken']) {
      optionalText(config[field], `target.config.${field}`);
    }
    if (config.pathStyle !== undefined) {
      boolean(config.pathStyle, 'target.config.pathStyle');
    }
  } else if (kind === 'webdav') {
    fields(config, [
      'id',
      'baseUrl',
      'username',
      'password',
      'bearerToken',
    ]);
    requiredText(config.baseUrl, 'target.config.baseUrl');
    for (const field of ['id', 'username', 'password', 'bearerToken']) {
      optionalText(config[field], `target.config.${field}`);
    }
  } else if (kind === 'sftp') {
    fields(config, [
      'id',
      'host',
      'port',
      'username',
      'password',
      'privateKey',
      'passphrase',
      'hostKeySha256',
      'rootPath',
      'connectTimeoutMs',
      'operationTimeoutMs',
    ]);
    for (const field of ['host', 'username', 'hostKeySha256', 'rootPath']) {
      requiredText(config[field], `target.config.${field}`);
    }
    for (
      const field of ['id', 'password', 'privateKey', 'passphrase']
    ) optionalText(config[field], `target.config.${field}`);
    if (config.port !== undefined) {
      integer(config.port, 'target.config.port', 1);
    }
    for (const field of ['connectTimeoutMs', 'operationTimeoutMs']) {
      if (config[field] !== undefined) {
        integer(config[field], `target.config.${field}`, 1);
      }
    }
  } else {
    invalidBody('Unsupported backup destination kind');
  }
  return target as unknown as DestinationTarget;
}

function destinationSchedule(value: unknown): DestinationSchedule {
  const schedule = object(value, 'schedule');
  fields(schedule, ['rule', 'timeZone', 'enabled']);
  const rule = object(schedule.rule, 'schedule.rule');
  const kind = requiredText(rule.kind, 'schedule.rule.kind');
  if (kind === 'interval') {
    fields(rule, ['kind', 'intervalMinutes']);
    const intervalMinutes = integer(
      rule.intervalMinutes,
      'schedule.rule.intervalMinutes',
      1,
    );
    if (intervalMinutes > MAX_INTERVAL_MINUTES) {
      invalidBody(
        `schedule.rule.intervalMinutes must be no greater than ${MAX_INTERVAL_MINUTES}`,
      );
    }
  } else if (kind === 'daily' || kind === 'weekly') {
    fields(
      rule,
      kind === 'daily'
        ? ['kind', 'hour', 'minute']
        : ['kind', 'weekday', 'hour', 'minute'],
    );
    integer(rule.hour, 'schedule.rule.hour');
    integer(rule.minute, 'schedule.rule.minute');
    if (kind === 'weekly') integer(rule.weekday, 'schedule.rule.weekday');
  } else {
    invalidBody('Unsupported backup schedule rule');
  }
  boolean(schedule.enabled, 'schedule.enabled');
  requiredText(schedule.timeZone, 'schedule.timeZone');
  const result = schedule as unknown as DestinationSchedule;
  try {
    validateSchedule(result);
  } catch {
    invalidBody('Invalid backup schedule');
  }
  return result;
}

function retentionPolicy(value: unknown): RetentionPolicy {
  const policy = object(value, 'retention');
  fields(policy, [
    'recent',
    'hourly',
    'daily',
    'weekly',
    'monthly',
    'timeZone',
    'budgetBytes',
  ]);
  for (const field of ['recent', 'hourly', 'daily', 'weekly', 'monthly']) {
    integer(policy[field], `retention.${field}`);
  }
  requiredText(policy.timeZone, 'retention.timeZone');
  if (policy.budgetBytes !== undefined && policy.budgetBytes !== null) {
    integer(policy.budgetBytes, 'retention.budgetBytes');
  }
  const result = policy as unknown as RetentionPolicy;
  try {
    validateRetentionPolicy(result);
  } catch {
    invalidBody('Invalid backup retention policy');
  }
  return result;
}

function runOptions(body: Body): RunDestinationOptions {
  const kind = body.kind ?? 'manual';
  if (kind !== 'manual' && kind !== 'maintenance') {
    invalidBody('kind must be manual or maintenance');
  }
  return {
    kind,
    label: optionalText(body.label, 'label'),
    maintenanceLinkId: optionalText(
      body.maintenanceLinkId,
      'maintenanceLinkId',
    ),
  };
}

function notificationInput(body: Body): NotificationInput {
  const input: NotificationInput = {};
  if (body.channels !== undefined) {
    if (!Array.isArray(body.channels)) invalidBody('channels must be an array');
    input.channels = body.channels.map(notificationChannel);
  }
  if (body.heartbeat !== undefined) {
    if (body.heartbeat === null) input.heartbeat = null;
    else {
      const heartbeat = object(body.heartbeat, 'heartbeat');
      fields(heartbeat, ['url', 'bearerToken']);
      input.heartbeat = {
        url: requiredText(heartbeat.url, 'heartbeat.url'),
        bearerToken: optionalText(
          heartbeat.bearerToken,
          'heartbeat.bearerToken',
        ),
      };
    }
  }
  if (body.staleAfterMs !== undefined) {
    input.staleAfterMs = integer(body.staleAfterMs, 'staleAfterMs', 1);
  }
  return input;
}

function notificationChannel(value: unknown): NotificationChannel {
  const channel = object(value, 'notification channel');
  const id = requiredText(channel.id, 'channel.id');
  const kind = requiredText(channel.kind, 'channel.kind');
  if (kind === 'admin') {
    fields(channel, ['id', 'kind']);
    return { id, kind };
  }
  if (kind === 'matrix') {
    fields(channel, ['id', 'kind', 'roomId']);
    return { id, kind, roomId: requiredText(channel.roomId, 'channel.roomId') };
  }
  if (kind === 'webhook') {
    fields(channel, ['id', 'kind', 'url', 'bearerToken']);
    return {
      id,
      kind,
      url: requiredText(channel.url, 'channel.url'),
      bearerToken: optionalText(channel.bearerToken, 'channel.bearerToken'),
    };
  }
  if (kind === 'ntfy') {
    fields(channel, ['id', 'kind', 'url', 'topic', 'bearerToken']);
    return {
      id,
      kind,
      url: requiredText(channel.url, 'channel.url'),
      topic: optionalText(channel.topic, 'channel.topic'),
      bearerToken: optionalText(channel.bearerToken, 'channel.bearerToken'),
    };
  }
  return invalidBody('Unsupported notification channel kind');
}
