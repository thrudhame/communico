import { timingSafeEqual } from 'node:crypto';
import { join } from '@std/path';
import {
  parseRecoveryKit,
  type RecoveryKit,
} from '#engine/backup/automated/kit.ts';
import {
  inspectBackupDestination,
  type RecoveryReadOptions,
  type RecoveryWriterEpoch,
  runPracticeRestore,
  runReplacementRestore,
} from '#engine/backup/automated/recovery.ts';
import type { BackupDestinationAdapter } from '#engine/backup/automated/repository.ts';

export type RecoveryHttpOptions = {
  adapter: BackupDestinationAdapter;
  practiceRoot: string;
  targetDir?: string;
  retentionDir?: string;
  stateDir?: string;
  retiredEpochs?: readonly RecoveryWriterEpoch[];
  retiredWriterPublicKeys?: readonly string[];
  hostname?: string;
  now?: () => number;
  onBootstrapCode?: (code: string) => void;
};

export type RecoveryHttpHandler = {
  (request: Request, info?: Deno.ServeHandlerInfo): Promise<Response>;
  readonly bootstrapCode: string;
  readonly hostname: string;
};

class RecoveryHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'RecoveryHttpError';
  }
}

const encoder = new TextEncoder();
const maximumBodyBytes = 64 * 1024;

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

function loopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === '::1';
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}

function assertLoopbackRequest(
  request: Request,
  info?: Deno.ServeHandlerInfo,
): URL {
  const url = new URL(request.url);
  if (url.protocol !== 'http:' || !loopbackHostname(url.hostname)) {
    throw new RecoveryHttpError(403, 'recovery HTTP requires a loopback URL');
  }
  const host = request.headers.get('host');
  if (host !== null) {
    let hostUrl: URL;
    try {
      hostUrl = new URL('http://' + host);
    } catch {
      throw new RecoveryHttpError(403, 'recovery HTTP Host header is invalid');
    }
    if (!loopbackHostname(hostUrl.hostname) || hostUrl.host !== url.host) {
      throw new RecoveryHttpError(
        403,
        'recovery HTTP Host header is not loopback',
      );
    }
  }
  const origin = request.headers.get('origin');
  if (origin !== null) {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      throw new RecoveryHttpError(403, 'recovery HTTP Origin is invalid');
    }
    if (
      originUrl.protocol !== 'http:' ||
      !loopbackHostname(originUrl.hostname) || originUrl.host !== url.host
    ) {
      throw new RecoveryHttpError(
        403,
        'recovery HTTP Origin must be the same loopback origin',
      );
    }
  }
  const fetchSite = request.headers.get('sec-fetch-site');
  if (
    fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none'
  ) {
    throw new RecoveryHttpError(
      403,
      'cross-site recovery requests are refused',
    );
  }
  const address = info?.remoteAddr;
  if (
    address === undefined || address.transport !== 'tcp' ||
    !('hostname' in address) || !loopbackHostname(address.hostname)
  ) {
    throw new RecoveryHttpError(
      403,
      'recovery HTTP accepts loopback TCP peers only',
    );
  }
  return url;
}

function bearerToken(request: Request): string | null {
  const authorization = request.headers.get('authorization');
  if (authorization === null || !authorization.startsWith('Bearer ')) {
    return null;
  }
  return authorization.slice('Bearer '.length);
}

async function requestTextWithinLimit(request: Request): Promise<string> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      bytes += value.byteLength;
      if (bytes > maximumBodyBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RecoveryHttpError(413, 'recovery request is too large');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

async function requestRecord(
  request: Request,
): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('content-type');
  if (contentType?.split(';', 1)[0].trim() !== 'application/json') {
    throw new RecoveryHttpError(415, 'recovery request must be JSON');
  }
  const contentLength = request.headers.get('content-length');
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength) || Number(contentLength) > maximumBodyBytes)
  ) {
    throw new RecoveryHttpError(413, 'recovery request is too large');
  }
  const text = await requestTextWithinLimit(request);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RecoveryHttpError(400, 'recovery request contains invalid JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RecoveryHttpError(400, 'recovery request must be a JSON object');
  }
  return value as Record<string, unknown>;
}

async function recoveryKit(
  body: Record<string, unknown>,
  secrets: string[],
): Promise<RecoveryKit> {
  if (
    body.kit === null || typeof body.kit !== 'object' || Array.isArray(body.kit)
  ) {
    throw new RecoveryHttpError(400, 'recovery kit is required');
  }
  const identity = (body.kit as Record<string, unknown>).identity;
  if (typeof identity === 'string') secrets.push(identity);
  try {
    return await parseRecoveryKit(JSON.stringify(body.kit));
  } catch (error) {
    throw new RecoveryHttpError(
      400,
      'recovery kit is invalid: ' +
        (error instanceof Error ? error.message : String(error)),
    );
  }
}

function selectedPoint(body: Record<string, unknown>): string | undefined {
  if (body.pointId === undefined) return undefined;
  if (typeof body.pointId !== 'string' || body.pointId.length === 0) {
    throw new RecoveryHttpError(400, 'pointId must be a nonempty string');
  }
  return body.pointId;
}

function restoreManagedHttpsKeys(body: Record<string, unknown>): boolean {
  const value = body.restoreManagedHttpsKeys;
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new RecoveryHttpError(
      400,
      'restoreManagedHttpsKeys must be a boolean',
    );
  }
  return value;
}

function safeError(error: unknown, secrets: readonly string[]): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets.filter((value) => value.length > 0)) {
    message = message.split(secret).join('[redacted]');
  }
  return message.replace(/AGE-SECRET-KEY-[A-Za-z0-9]+/g, '[redacted]');
}

export function createRecoveryHttpHandler(
  options: RecoveryHttpOptions,
): RecoveryHttpHandler {
  const hostname = options.hostname ?? '127.0.0.1';
  if (!loopbackHostname(hostname)) {
    throw new Error('recovery HTTP must bind to 127.0.0.1 or ::1');
  }
  let bootstrapCode: string | null = randomToken();
  let sessionToken: string | null = null;
  const publicBootstrapCode = bootstrapCode;
  (options.onBootstrapCode ?? ((code: string) => {
    console.info('Communico recovery bootstrap code: ' + code);
  }))(publicBootstrapCode);

  const readOptions = (
    kit: RecoveryKit,
    pointId: string | undefined,
  ): RecoveryReadOptions => ({
    adapter: options.adapter,
    kit,
    ...(pointId === undefined ? {} : { pointId }),
    retiredEpochs: options.retiredEpochs,
    retiredWriterPublicKeys: options.retiredWriterPublicKeys,
    now: options.now,
  });

  const handler = async (
    request: Request,
    info?: Deno.ServeHandlerInfo,
  ): Promise<Response> => {
    const secrets: string[] = [];
    try {
      const url = assertLoopbackRequest(request, info);
      if (request.method !== 'POST') {
        throw new RecoveryHttpError(405, 'recovery endpoints require POST');
      }
      if (url.pathname === '/bootstrap') {
        if (bootstrapCode === null || sessionToken !== null) {
          throw new RecoveryHttpError(
            401,
            'recovery bootstrap code has already been used',
          );
        }
        const presented = request.headers.get('x-recovery-bootstrap-code') ??
          bearerToken(request);
        if (
          presented === null || !constantTimeEqual(presented, bootstrapCode)
        ) {
          throw new RecoveryHttpError(401, 'invalid recovery bootstrap code');
        }
        bootstrapCode = null;
        sessionToken = randomToken();
        return jsonResponse({ sessionToken });
      }
      if (
        sessionToken === null || bearerToken(request) === null ||
        !constantTimeEqual(bearerToken(request)!, sessionToken)
      ) {
        throw new RecoveryHttpError(
          401,
          'recovery session is not authenticated',
        );
      }
      if (!['/inspect', '/practice', '/restore'].includes(url.pathname)) {
        throw new RecoveryHttpError(404, 'unknown recovery endpoint');
      }
      const body = await requestRecord(request);
      const kit = await recoveryKit(body, secrets);
      const pointId = selectedPoint(body);
      if (url.pathname === '/inspect') {
        return jsonResponse(
          await inspectBackupDestination(readOptions(kit, pointId)),
        );
      }
      if (url.pathname === '/practice') {
        return jsonResponse(
          await runPracticeRestore({
            ...readOptions(kit, pointId),
            candidateDir: join(
              options.practiceRoot,
              'candidate-' + crypto.randomUUID(),
            ),
            restoreManagedHttpsKeys: restoreManagedHttpsKeys(body),
          }),
        );
      }
      if (options.targetDir === undefined) {
        throw new RecoveryHttpError(
          409,
          'replacement recovery target is not configured',
        );
      }
      return jsonResponse(
        await runReplacementRestore({
          ...readOptions(kit, pointId),
          targetDir: options.targetDir,
          retentionDir: options.retentionDir,
          stateDir: options.stateDir,
          replace: body.replace === true,
          oldServerFenced: body.oldServerFenced === true,
          restoreManagedHttpsKeys: restoreManagedHttpsKeys(body),
        }),
      );
    } catch (error) {
      const status = error instanceof RecoveryHttpError ? error.status : 400;
      return jsonResponse({ error: safeError(error, secrets) }, status);
    }
  };
  return Object.assign(handler, {
    bootstrapCode: publicBootstrapCode,
    hostname,
  });
}
