export type BackupIncidentKind =
  | 'backup_failed'
  | 'stale_protection'
  | 'budget_shortfall'
  | 'damage_detected'
  | 'key_rotated'
  | 'recovery_completed';

export type BackupSeverity = 'info' | 'warning' | 'critical';

export type BackupAlertEvent = {
  id: string;
  destinationId: string;
  kind: BackupIncidentKind;
  severity: BackupSeverity;
  fingerprint: string;
  summary: string;
  remedy: string;
  occurredAt: string;
  resolved?: boolean;
};

export type NotificationChannel =
  | { id: string; kind: 'admin' }
  | { id: string; kind: 'matrix'; roomId: string }
  | {
    id: string;
    kind: 'webhook';
    url: string;
    bearerToken?: string;
  }
  | {
    id: string;
    kind: 'ntfy';
    url: string;
    topic?: string;
    bearerToken?: string;
  };

export type NotificationDeliveryResult = {
  channelId: string;
  kind: NotificationChannel['kind'];
  ok: boolean;
  status?: number;
  error?: string;
  attemptedAt: string;
};

export type HeartbeatConfig = {
  url: string;
  bearerToken?: string;
};

type NotificationSinks = {
  admin?: (event: BackupAlertEvent) => Promise<void> | void;
  matrix?: (
    roomId: string,
    text: string,
    event: BackupAlertEvent,
  ) => Promise<void> | void;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
};

type DeliveryOutcome = {
  status?: number;
  error?: string;
};

const defaultTimeoutMs = 15_000;

const kindLabels: Record<BackupIncidentKind, string> = {
  backup_failed: 'Backup failure',
  stale_protection: 'Stale backup protection',
  budget_shortfall: 'Backup storage budget shortfall',
  damage_detected: 'Backup damage',
  key_rotated: 'Backup key rotation',
  recovery_completed: 'Backup recovery completed',
};

function incidentKey(destinationId: string, kind: BackupIncidentKind): string {
  return destinationId + ':' + kind;
}

export class BackupIncidentTracker {
  #open = new Map<string, BackupAlertEvent>();

  record(event: BackupAlertEvent): {
    emit: boolean;
    event: BackupAlertEvent;
  } {
    const key = incidentKey(event.destinationId, event.kind);
    const current = this.#open.get(key);
    if (current && current.fingerprint === event.fingerprint) {
      return { emit: false, event: { ...current } };
    }
    const recorded = { ...event };
    this.#open.set(key, recorded);
    return { emit: true, event: { ...recorded } };
  }

  resolve(
    destinationId: string,
    kind: BackupIncidentKind,
    resolvedAt: string,
    summary: string,
  ): BackupAlertEvent | null {
    const key = incidentKey(destinationId, kind);
    const current = this.#open.get(key);
    if (!current) return null;
    this.#open.delete(key);
    return {
      ...current,
      severity: 'info',
      summary,
      remedy: 'No action is required.',
      occurredAt: resolvedAt,
      resolved: true,
    };
  }

  openIncidents(): BackupAlertEvent[] {
    return [...this.#open.values()].map((event) => ({ ...event }));
  }
}

function ascii(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/[^\x20-\x7E\n]/g, '?');
}

function asciiLine(value: string): string {
  const line = ascii(value).replace(/\s+/g, ' ').trim();
  return line.length <= 160 ? line : line.slice(0, 157) + '...';
}

export function formatBackupAlert(event: BackupAlertEvent): {
  title: string;
  body: string;
  payload: Record<string, unknown>;
} {
  const label = kindLabels[event.kind];
  const summary = asciiLine(event.summary);
  const title = asciiLine(
    'Communico backup' + (event.resolved ? ' recovery: ' : ': ') +
      (summary || label),
  );
  const body = ascii([
    'Kind: ' + label,
    'Destination: ' + event.destinationId,
    'Severity: ' + event.severity,
    'Summary: ' + event.summary,
    'Remedy: ' + event.remedy,
    'Occurred at: ' + event.occurredAt,
    'Status: ' + (event.resolved ? 'resolved' : 'open'),
  ].join('\n'));
  return {
    title,
    body,
    payload: {
      id: event.id,
      destinationId: event.destinationId,
      kind: event.kind,
      severity: event.severity,
      summary: event.summary,
      remedy: event.remedy,
      occurredAt: event.occurredAt,
      resolved: event.resolved === true,
    },
  };
}

function bearerTokens(
  channels: readonly NotificationChannel[],
): string[] {
  const tokens: string[] = [];
  for (const channel of channels) {
    if ('bearerToken' in channel && channel.bearerToken) {
      tokens.push(channel.bearerToken);
    }
  }
  return tokens;
}

function redactCredentialUrls(message: string): string {
  return message.replace(/https?:\/\/[^\s]+/gi, (match) => {
    const url = URL.parse(match);
    if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
      return url.origin + '/[redacted]';
    }
    return '[redacted]';
  });
}

function safeError(error: unknown, secrets: readonly string[]): string {
  let message: string;
  try {
    message = error instanceof Error ? error.message : String(error);
  } catch {
    message = 'Unknown notification delivery error.';
  }
  message = redactCredentialUrls(message);
  for (const secret of secrets) {
    if (secret) message = message.split(secret).join('[redacted]');
  }
  return ascii(message) || 'Unknown notification delivery error.';
}

function authorizationHeaders(token?: string): Record<string, string> {
  return token ? { authorization: 'Bearer ' + token } : {};
}

function httpUrl(value: string): URL {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new Error('URL must be a valid HTTP or HTTPS URL.');
  }
  return url;
}

function joinedHttpUrl(base: string, segment: string): string {
  const url = httpUrl(base);
  url.pathname = url.pathname.replace(/\/+$/, '') + '/' +
    encodeURIComponent(segment);
  return url.href;
}

async function request(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<DeliveryOutcome> {
  const response = await fetcher(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  try {
    await response.body?.cancel();
  } catch {
    // Delivery is determined by the completed response, not body cleanup.
  }
  return {
    status: response.status,
    ...(response.ok ? {} : { error: 'HTTP ' + response.status }),
  };
}

function ntfyPriority(severity: BackupSeverity): string {
  if (severity === 'critical') return 'high';
  if (severity === 'warning') return 'default';
  return 'low';
}

async function deliver(
  event: BackupAlertEvent,
  channel: NotificationChannel,
  formatted: ReturnType<typeof formatBackupAlert>,
  fetcher: typeof fetch,
  sinks: NotificationSinks,
  timeoutMs: number,
): Promise<DeliveryOutcome> {
  if (channel.kind === 'admin') {
    if (!sinks.admin) {
      throw new Error('Admin notification sink is not configured.');
    }
    await sinks.admin(event);
    return {};
  }
  if (channel.kind === 'matrix') {
    if (!sinks.matrix) {
      throw new Error('Matrix notification sink is not configured.');
    }
    await sinks.matrix(
      channel.roomId,
      formatted.title + '\n' + formatted.body,
      event,
    );
    return {};
  }
  if (channel.kind === 'webhook') {
    return await request(fetcher, httpUrl(channel.url).href, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authorizationHeaders(channel.bearerToken),
      },
      body: JSON.stringify({
        title: formatted.title,
        body: formatted.body,
        event: formatted.payload,
      }),
    }, timeoutMs);
  }
  const url = channel.topic
    ? joinedHttpUrl(channel.url, channel.topic)
    : httpUrl(channel.url).href;
  return await request(fetcher, url, {
    method: 'POST',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      Title: formatted.title,
      Priority: ntfyPriority(event.severity),
      Tags: 'backup,' + event.kind,
      ...authorizationHeaders(channel.bearerToken),
    },
    body: formatted.body,
  }, timeoutMs);
}

export async function dispatchBackupNotification(
  event: BackupAlertEvent,
  channels: readonly NotificationChannel[],
  sinks: NotificationSinks = {},
): Promise<NotificationDeliveryResult[]> {
  const fetcher = sinks.fetch ?? globalThis.fetch;
  const now = sinks.now ?? (() => new Date());
  const formatted = formatBackupAlert(event);
  const secrets = bearerTokens(channels);
  const timeoutMs = sinks.timeoutMs ?? defaultTimeoutMs;
  return await Promise.all(channels.map(async (channel) => {
    const base = {
      channelId: channel.id,
      kind: channel.kind,
      attemptedAt: now().toISOString(),
    };
    try {
      const outcome = await deliver(
        event,
        channel,
        formatted,
        fetcher,
        sinks,
        timeoutMs,
      );
      return {
        ...base,
        ok: outcome.error === undefined,
        ...(outcome.status === undefined ? {} : { status: outcome.status }),
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
      };
    } catch (error) {
      return {
        ...base,
        ok: false,
        error: safeError(error, secrets),
      };
    }
  }));
}

export async function sendTestBackupNotification(
  destinationId: string,
  channels: readonly NotificationChannel[],
  sinks: NotificationSinks = {},
): Promise<NotificationDeliveryResult[]> {
  const occurredAt = (sinks.now ? sinks.now() : new Date()).toISOString();
  const event: BackupAlertEvent = {
    id: 'test:' + destinationId + ':' + occurredAt,
    destinationId,
    kind: 'recovery_completed',
    severity: 'info',
    fingerprint: 'test',
    summary: 'TEST: Communico backup delivery test for ' + destinationId + '.',
    remedy: 'No action is required; this is only a delivery test.',
    occurredAt,
  };
  return await dispatchBackupNotification(event, channels, sinks);
}

export async function pingBackupHeartbeat(
  config: HeartbeatConfig,
  state: 'start' | 'success' | 'fail',
  options: { fetch?: typeof fetch; now?: () => Date; timeoutMs?: number } = {},
): Promise<{
  ok: boolean;
  status?: number;
  error?: string;
  attemptedAt: string;
}> {
  const attemptedAt = (options.now ? options.now() : new Date()).toISOString();
  const secrets = config.bearerToken ? [config.bearerToken] : [];
  try {
    const url = state === 'success'
      ? httpUrl(config.url).href
      : joinedHttpUrl(config.url, state);
    const outcome = await request(options.fetch ?? globalThis.fetch, url, {
      method: 'GET',
      headers: authorizationHeaders(config.bearerToken),
    }, options.timeoutMs ?? defaultTimeoutMs);
    return {
      ok: outcome.error === undefined,
      attemptedAt,
      ...(outcome.status === undefined ? {} : { status: outcome.status }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    };
  } catch (error) {
    return {
      ok: false,
      error: safeError(error, secrets),
      attemptedAt,
    };
  }
}
