import { SaxesParser } from 'saxes';
import { b2S3Region } from '#engine/backup/automated/b2-discovery.ts';
import {
  parseB2Versions,
  requireB2VersionId,
} from '#engine/backup/automated/b2-versions.ts';
import {
  type SignedCommitRecord,
  type SignedRetentionRecord,
} from '#engine/backup/automated/kit.ts';
import {
  type BackupDestinationAdapter,
  type CapabilityReport,
  type HoldRecord,
  type ObjectReceipt,
} from '#engine/backup/automated/repository.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { abortable } from '#engine/net/abort.ts';

export type S3AdapterConfig = {
  id?: string;
  endpoint: string;
  bucket: string;
  region: string;
  prefix?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  pathStyle?: boolean;
  fetch?: typeof fetch;
};

type Directory = 'objects' | 'commits' | 'retirements' | 'holds' | 'probes';

type S3ListPage = {
  keys: string[];
  isTruncated: boolean;
  nextContinuationToken?: string;
};

const algorithm = 'AWS4-HMAC-SHA256';
const encoder = new TextEncoder();
const emptyBytes = new Uint8Array();

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function canonicalPath(url: URL): string {
  const path = url.pathname || '/';
  return path.split('/').map((segment) =>
    encodeRfc3986(decodeURIComponent(segment))
  ).join('/');
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams.entries()].map(([key, value]) => ({
    key: encodeRfc3986(key),
    value: encodeRfc3986(value),
  })).sort((left, right) => {
    if (left.key !== right.key) return left.key < right.key ? -1 : 1;
    if (left.value === right.value) return 0;
    return left.value < right.value ? -1 : 1;
  }).map(({ key, value }) => key + '=' + value).join('&');
}

function canonicalUrl(url: URL): URL {
  const result = new URL(url);
  result.search = canonicalQuery(result);
  return result;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', bytes as BufferSource),
    ),
  );
}

async function hmac(
  key: Uint8Array | string,
  value: string,
): Promise<Uint8Array> {
  const keyBytes = typeof key === 'string' ? encoder.encode(key) : key;
  const imported = await crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      imported,
      encoder.encode(value) as BufferSource,
    ),
  );
}

function amzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export async function signS3Request(input: {
  method: string;
  url: URL;
  headers: Headers;
  payloadSha256: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now?: Date;
}): Promise<Headers> {
  const headers = new Headers(input.headers);
  const now = input.now ?? new Date();
  const timestamp = amzDate(now);
  const date = timestamp.slice(0, 8);
  headers.set('host', input.url.host);
  headers.set('x-amz-date', timestamp);
  headers.set('x-amz-content-sha256', input.payloadSha256);
  if (input.sessionToken !== undefined) {
    headers.set('x-amz-security-token', input.sessionToken);
  }
  headers.delete('authorization');

  const headerValues = new Map<string, string>();
  for (const [name, value] of headers.entries()) {
    headerValues.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '));
  }
  const signedHeaders = [...headerValues.keys()].sort();
  const canonicalHeaders = signedHeaders.map((name) =>
    name + ':' + headerValues.get(name) + '\n'
  ).join('');
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalPath(input.url),
    canonicalQuery(input.url),
    canonicalHeaders,
    signedHeaders.join(';'),
    input.payloadSha256,
  ].join('\n');
  const scope = date + '/' + input.region + '/s3/aws4_request';
  const stringToSign = [
    algorithm,
    timestamp,
    scope,
    await sha256Hex(encoder.encode(canonicalRequest)),
  ].join('\n');
  const dateKey = await hmac('AWS4' + input.secretAccessKey, date);
  const regionKey = await hmac(dateKey, input.region);
  const serviceKey = await hmac(regionKey, 's3');
  const signingKey = await hmac(serviceKey, 'aws4_request');
  const signature = hex(await hmac(signingKey, stringToSign));
  headers.set(
    'authorization',
    algorithm + ' Credential=' + input.accessKeyId + '/' + scope +
      ', SignedHeaders=' + signedHeaders.join(';') + ', Signature=' + signature,
  );
  return headers;
}

export function parseS3ListXml(xml: string): S3ListPage {
  const keys: string[] = [];
  const stack: string[] = [];
  let rootLocal: string | null = null;
  let capture: { name: string; depth: number; text: string } | null = null;
  let truncatedText: string | null = null;
  let nextContinuationToken: string | undefined;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', () => {
    throw new Error('malformed S3 listing');
  });
  parser.on('opentag', (node) => {
    if (stack.length === 0) rootLocal = node.local;
    const isKey = stack.length === 2 && stack[0] === 'ListBucketResult' &&
      stack[1] === 'Contents' && node.local === 'Key';
    const isTruncated = stack.length === 1 &&
      stack[0] === 'ListBucketResult' && node.local === 'IsTruncated';
    const isToken = stack.length === 1 && stack[0] === 'ListBucketResult' &&
      node.local === 'NextContinuationToken';
    stack.push(node.local);
    if (isKey || isTruncated || isToken) {
      capture = { name: node.local, depth: stack.length, text: '' };
    }
  });
  const text = (value: string) => {
    if (capture !== null) capture.text += value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    const depth = stack.length;
    const local = stack.pop();
    if (
      capture === null || capture.name !== local || capture.depth !== depth
    ) {
      return;
    }
    if (capture.name === 'Key') keys.push(capture.text);
    if (capture.name === 'IsTruncated') truncatedText = capture.text.trim();
    if (capture.name === 'NextContinuationToken') {
      nextContinuationToken = capture.text.trim();
    }
    capture = null;
  });
  try {
    parser.write(xml).close();
  } catch {
    throw new Error('invalid S3 listing XML');
  }
  if (rootLocal !== 'ListBucketResult') {
    throw new Error('invalid S3 listing root element');
  }
  if (truncatedText !== 'true' && truncatedText !== 'false') {
    throw new Error('invalid S3 listing truncation flag');
  }
  return {
    keys,
    isTruncated: truncatedText === 'true',
    nextContinuationToken,
  };
}

export function redactSecrets(
  message: string,
  secrets: readonly string[],
): string {
  let result = message;
  const ordered = secrets.filter((secret) => secret.length > 0).sort((a, b) =>
    b.length - a.length
  );
  for (const secret of ordered) {
    result = result.split(secret).join('[redacted]');
  }
  return result;
}

function assertValidId(id: string): void {
  if (
    typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)
  ) {
    throw new Error('invalid backup repository identifier');
  }
}

function normalizePrefix(prefix: string | undefined): string {
  if (prefix === undefined) return '';
  const normalized = prefix.replace(/^\/+|\/+$/g, '');
  if (normalized === '') return '';
  const segments = normalized.split('/');
  if (
    segments.some((segment) =>
      segment === '' || segment === '.' || segment === '..'
    )
  ) {
    throw new Error('invalid S3 backup prefix');
  }
  return normalized + '/';
}

function validateHold(hold: HoldRecord, expectedId?: string): void {
  if (expectedId !== undefined && hold.holdId !== expectedId) {
    throw new Error('backup hold identifier does not match its record');
  }
  assertValidId(hold.holdId);
  if (!Array.isArray(hold.pointIds)) {
    throw new Error('backup hold point IDs must be an array');
  }
  for (const pointId of hold.pointIds) assertValidId(pointId);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('invalid backup repository JSON');
  }
}

class S3HttpError extends Error {
  constructor(readonly status: number, readonly method: string) {
    super('S3 ' + method + ' request failed with HTTP ' + status);
  }
}

export function s3WriterFailure(checks: CapabilityReport['checks']): string {
  if (checks.within_deadline === false) {
    return 'S3 writer check timed out. Check the endpoint and network connection, then retry.';
  }
  if (checks.b2_versioned_write !== undefined) {
    return 'Could not verify B2 versioned writes. Check the bucket, prefix and permission to list, read, write and delete file versions.';
  }
  if (checks.conditional_put_supported === false) {
    return 'The S3 endpoint rejected conditional PUT (HTTP 501). Use storage that supports If-None-Match: * to prevent overwrites.';
  }
  if (
    checks.write &&
    (!checks.conditional_write || (checks.read && !checks.read_back))
  ) {
    return 'Could not verify S3 conditional writes. Use storage that rejects overwrites and preserves the original object.';
  }
  if (checks.conditional_write && !checks.read) {
    return 'Could not read the S3 probe. Check read permission for the bucket and prefix.';
  }
  return 'Check the S3 endpoint, bucket, prefix and list, read, write and delete permissions.';
}

export class S3BackupAdapter implements BackupDestinationAdapter {
  readonly id: string;
  private readonly endpoint: URL;
  private readonly bucket: string;
  private readonly region: string;
  private readonly prefix: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly sessionToken?: string;
  private readonly pathStyle: boolean;
  private readonly b2: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(config: S3AdapterConfig) {
    this.endpoint = new URL(config.endpoint);
    if (
      (this.endpoint.protocol !== 'http:' &&
        this.endpoint.protocol !== 'https:') ||
      this.endpoint.username !== '' || this.endpoint.password !== '' ||
      this.endpoint.search !== '' || this.endpoint.hash !== ''
    ) {
      throw new Error('invalid S3 endpoint');
    }
    if (!this.endpoint.pathname.endsWith('/')) {
      this.endpoint.pathname += '/';
    }
    if (
      config.bucket === '' || config.bucket.includes('/') ||
      config.region === '' || config.accessKeyId === '' ||
      config.secretAccessKey === ''
    ) {
      throw new Error('invalid S3 adapter configuration');
    }
    this.bucket = config.bucket;
    this.region = config.region;
    const b2Region = b2S3Region(config.endpoint.replace(/\/$/, ''));
    this.b2 = b2Region !== undefined && b2Region === this.region;
    this.prefix = normalizePrefix(config.prefix);
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.sessionToken = config.sessionToken;
    this.pathStyle = config.pathStyle ?? false;
    this.fetchImpl = config.fetch ?? globalThis.fetch;
    this.id = config.id ?? 's3:' + this.endpoint.host + '/' + this.bucket +
        '/' + this.prefix;
  }

  private get secrets(): string[] {
    return [this.accessKeyId, this.secretAccessKey, this.sessionToken ?? ''];
  }

  private get writeCheck(): string {
    return this.b2 ? 'b2_versioned_write' : 'conditional_write';
  }

  private async guard<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const message = redactSecrets(errorDetail(error), this.secrets);
      if (error instanceof Deno.errors.AlreadyExists) {
        throw new Deno.errors.AlreadyExists(message);
      }
      throw new Error(message);
    }
  }

  private key(directory: Directory, id: string, suffix = ''): string {
    assertValidId(id);
    return this.prefix + directory + '/' + id + suffix;
  }

  private objectUrl(key: string): URL {
    const url = new URL(this.endpoint);
    if (!this.pathStyle) url.hostname = this.bucket + '.' + url.hostname;
    const path = (this.pathStyle ? this.bucket + '/' + key : key)
      .split('/').map(encodeRfc3986).join('/');
    url.pathname = this.endpoint.pathname + path;
    return url;
  }

  private async request(
    method: string,
    url: URL,
    signal?: AbortSignal,
    bytes: Uint8Array = emptyBytes,
    headers = new Headers(),
    acceptedStatuses: number[] = [200],
  ): Promise<Response> {
    signal?.throwIfAborted();
    const requestUrl = canonicalUrl(url);
    const payloadSha256 = await sha256Hex(bytes);
    const signed = await signS3Request({
      method,
      url: requestUrl,
      headers,
      payloadSha256,
      region: this.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      sessionToken: this.sessionToken,
    });
    const hasBody = method !== 'GET' && method !== 'HEAD';
    signal?.throwIfAborted();
    const response = await this.fetchImpl(requestUrl, {
      method,
      signal,
      headers: signed,
      body: hasBody ? bytes as BodyInit : undefined,
      redirect: 'error',
    });
    signal?.throwIfAborted();
    if (!acceptedStatuses.includes(response.status)) {
      await response.body?.cancel();
      throw new S3HttpError(response.status, method);
    }
    return response;
  }

  private async readKey(
    key: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return await this.readUrl(this.objectUrl(key), signal);
  }

  private async readUrl(url: URL, signal?: AbortSignal): Promise<Uint8Array> {
    const response = await this.request('GET', url, signal);
    const version = url.searchParams.get('versionId');
    if (version && response.headers.get('x-amz-version-id') !== version) {
      await response.body?.cancel();
      throw new Error('B2 read-back version mismatch');
    }
    const bytes = await abortable(signal, () => response.arrayBuffer());
    return new Uint8Array(bytes);
  }

  private async b2Versions(key: string, signal?: AbortSignal) {
    const url = this.objectUrl('');
    url.searchParams.set('versions', '');
    url.searchParams.set('prefix', key);
    url.searchParams.set('max-keys', '2');
    const bytes = await this.readUrl(url, signal);
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return parseB2Versions(xml, key);
  }

  private async putB2(
    key: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<URL> {
    if ((await this.b2Versions(key, signal)).length) {
      throw new Deno.errors.AlreadyExists('backup object already exists');
    }
    const url = this.objectUrl(key);
    const response = await this.request('PUT', url, signal, bytes);
    await response.body?.cancel();
    const id = requireB2VersionId(response.headers.get('x-amz-version-id'));
    url.searchParams.set('versionId', id);
    return url;
  }

  private async putConditional(
    key: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<URL> {
    const url = this.objectUrl(key);
    const headers = new Headers({ 'If-None-Match': '*' });
    const response = await this.request(
      'PUT',
      url,
      signal,
      bytes,
      headers,
      [200, 201, 204, 409, 412],
    );
    if (response.status === 409) {
      await response.body?.cancel();
      throw new Error('S3 conditional request conflict (HTTP 409)');
    }
    if (response.status === 412) {
      await response.body?.cancel();
      throw new Deno.errors.AlreadyExists('backup object already exists');
    }
    await response.body?.cancel();
    return url;
  }

  private async writeVerified(
    key: string,
    bytes: Uint8Array,
    { json, signal }: { json?: string; signal?: AbortSignal } = {},
  ): Promise<{ url: URL; digest: string }> {
    const url = this.b2
      ? await this.putB2(key, bytes, signal)
      : await this.putConditional(key, bytes, signal);
    try {
      const digest = await this.verifyReadBack(url, bytes, signal);
      if (json !== undefined) {
        const stored = await this.readJsonKey(key, signal);
        if (canonicalJson(stored) !== json) {
          throw new Error('backup repository JSON read-back mismatch');
        }
      }
      if (this.b2) {
        // Observe conflicts after all reads. This is not an atomic create:
        // never choose a winner or a cleanup ID from the listing.
        const id = url.searchParams.get('versionId');
        const versions = await this.b2Versions(key, signal);
        if (
          versions.length !== 1 || versions[0].id !== id ||
          versions[0].marker || !versions[0].latest
        ) {
          throw new Error('B2 backup version conflict');
        }
      }
      return { url, digest };
    } catch (error) {
      if (this.b2 && !signal?.aborted) await this.deleteUrl(url, signal);
      throw error;
    }
  }

  private async verifyReadBack(
    url: URL,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<string> {
    const stored = await this.readUrl(url, signal);
    if (stored.length !== bytes.length) {
      throw new Error('backup object read-back length mismatch');
    }
    const [expectedDigest, storedDigest] = await Promise.all([
      sha256Hex(bytes),
      sha256Hex(stored),
    ]);
    if (expectedDigest !== storedDigest) {
      throw new Error('backup object read-back digest mismatch');
    }
    return storedDigest;
  }

  private async deleteUrl(url: URL, signal?: AbortSignal): Promise<void> {
    const response = await this.request(
      'DELETE',
      url,
      signal,
      emptyBytes,
      new Headers(),
      [200, 202, 204],
    );
    await response.body?.cancel();
  }

  private async hasKey(key: string, signal?: AbortSignal): Promise<boolean> {
    const response = await this.request(
      'HEAD',
      this.objectUrl(key),
      signal,
      emptyBytes,
      new Headers(),
      [200, 404],
    );
    await response.body?.cancel();
    if (response.status === 404) return false;
    return true;
  }

  private async listIds(
    directory: Directory,
    suffix = '',
    signal?: AbortSignal,
  ): Promise<string[]> {
    const prefix = this.prefix + directory + '/';
    const ids = new Set<string>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;
    do {
      const url = this.objectUrl('');
      url.searchParams.set('list-type', '2');
      url.searchParams.set('prefix', prefix);
      if (continuationToken !== undefined) {
        if (seenTokens.has(continuationToken)) {
          throw new Error('S3 listing continuation token repeated');
        }
        seenTokens.add(continuationToken);
        url.searchParams.set('continuation-token', continuationToken);
      }
      const response = await this.request('GET', url, signal);
      const xml = await abortable(signal, () => response.text());
      const page = parseS3ListXml(xml);
      for (const key of page.keys) {
        if (!key.startsWith(prefix)) {
          throw new Error('unexpected key in S3 backup listing');
        }
        const name = key.slice(prefix.length);
        if (!name.endsWith(suffix)) {
          throw new Error('unexpected entry in S3 backup listing');
        }
        const id = name.slice(0, name.length - suffix.length);
        assertValidId(id);
        ids.add(id);
      }
      if (page.isTruncated && !page.nextContinuationToken) {
        throw new Error('truncated S3 listing has no continuation token');
      }
      continuationToken = page.isTruncated
        ? page.nextContinuationToken
        : undefined;
    } while (continuationToken !== undefined);
    return [...ids].sort();
  }

  private async readJsonKey(
    key: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return parseJson(new TextDecoder('utf-8', { fatal: true }).decode(
      await this.readKey(key, signal),
    ));
  }

  private async writeJson(
    directory: Directory,
    id: string,
    value: unknown,
  ): Promise<void> {
    const key = this.key(directory, id, '.json');
    const json = canonicalJson(value);
    await this.writeVerified(key, encoder.encode(json), { json });
  }

  async putObject(id: string, bytes: Uint8Array): Promise<ObjectReceipt> {
    return await this.guard(async () => {
      const key = this.key('objects', id);
      const { digest } = await this.writeVerified(key, bytes);
      return { id, size: bytes.length, sha256: digest };
    });
  }

  async getObject(id: string): Promise<Uint8Array> {
    return await this.guard(() => this.readKey(this.key('objects', id)));
  }

  async hasObject(id: string): Promise<boolean> {
    return await this.guard(() => this.hasKey(this.key('objects', id)));
  }

  async listObjects(): Promise<string[]> {
    return await this.guard(() => this.listIds('objects'));
  }

  async deleteObject(id: string): Promise<void> {
    await this.guard(() =>
      this.deleteUrl(this.objectUrl(this.key('objects', id)))
    );
  }

  async publishCommit(
    pointId: string,
    record: SignedCommitRecord,
  ): Promise<void> {
    await this.guard(() => this.writeJson('commits', pointId, record));
  }

  async readCommit(pointId: string): Promise<SignedCommitRecord> {
    return await this.guard(async () =>
      await this.readJsonKey(
        this.key('commits', pointId, '.json'),
      ) as SignedCommitRecord
    );
  }

  async listCommits(): Promise<string[]> {
    return await this.guard(() => this.listIds('commits', '.json'));
  }

  async publishRetirement(
    recordId: string,
    record: SignedRetentionRecord,
  ): Promise<void> {
    await this.guard(() => this.writeJson('retirements', recordId, record));
  }

  async listRetirements(): Promise<
    { id: string; record: SignedRetentionRecord }[]
  > {
    return await this.guard(async () => {
      const records: { id: string; record: SignedRetentionRecord }[] = [];
      for (const id of await this.listIds('retirements', '.json')) {
        const record = await this.readJsonKey(
          this.key('retirements', id, '.json'),
        ) as SignedRetentionRecord;
        records.push({ id, record });
      }
      return records;
    });
  }

  async acquireHold(hold: HoldRecord): Promise<void> {
    await this.guard(async () => {
      validateHold(hold);
      await this.writeJson('holds', hold.holdId, hold);
    });
  }

  async releaseHold(holdId: string): Promise<void> {
    await this.guard(() =>
      this.deleteUrl(this.objectUrl(this.key('holds', holdId, '.json')))
    );
  }

  async listHolds(): Promise<HoldRecord[]> {
    return await this.guard(async () => {
      const holds: HoldRecord[] = [];
      for (const id of await this.listIds('holds', '.json')) {
        const hold = await this.readJsonKey(
          this.key('holds', id, '.json'),
        ) as HoldRecord;
        validateHold(hold, id);
        holds.push(hold);
      }
      return holds;
    });
  }

  async testReadOnly(): Promise<CapabilityReport> {
    const checks = { commit_listing: false };
    try {
      await this.listCommits();
      checks.commit_listing = true;
      return { mode: 'read_only', ok: true, checks };
    } catch (error) {
      return {
        mode: 'read_only',
        ok: false,
        checks,
        detail: redactSecrets(errorDetail(error), this.secrets),
      };
    }
  }

  async testWriter(): Promise<CapabilityReport> {
    const signal = AbortSignal.timeout(15000);
    const checks: CapabilityReport['checks'] = {
      write: false,
      [this.writeCheck]: false,
      read: false,
      read_back: false,
      listing: false,
      delete: false,
    };
    try {
      // Bound the full operation, including signing and best-effort cleanup,
      // even when an injected transport ignores cancellation.
      await abortable(signal, () => this.probeWriter(checks, signal));
      signal.throwIfAborted();
      return { mode: 'writer', ok: true, checks };
    } catch (error) {
      if (signal.aborted) {
        checks.within_deadline = false;
      } else if (
        !this.b2 && error instanceof S3HttpError && error.method === 'PUT' &&
        error.status === 501
      ) {
        checks.conditional_put_supported = false;
      }
      return {
        mode: 'writer',
        ok: false,
        checks: { ...checks },
        detail: s3WriterFailure(checks),
      };
    }
  }

  private async writeProbe(
    key: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<URL> {
    // Generic S3 probes check the conditional response before any read.
    if (!this.b2) return await this.putConditional(key, bytes, signal);
    return (await this.writeVerified(key, bytes, { signal })).url;
  }

  private async probeWriter(
    checks: CapabilityReport['checks'],
    signal: AbortSignal,
  ): Promise<void> {
    const probeId = 'probe-' + crypto.randomUUID();
    const key = this.key('probes', probeId);
    const bytes = crypto.getRandomValues(new Uint8Array(64));
    let cleanup: URL | undefined;
    try {
      cleanup = await this.writeProbe(key, bytes, signal);
      checks.write = true;
      const different = bytes.slice();
      different[0] ^= 1;
      try {
        const duplicate = await this.writeProbe(key, different, signal);
        if (this.b2) await this.deleteUrl(duplicate, signal);
        throw new Error('S3 accepted a duplicate write');
      } catch (error) {
        if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      }
      checks[this.writeCheck] = true;
      const stored = await this.readKey(key, signal);
      checks.read = true;
      if (stored.length !== bytes.length) {
        throw new Error('backup writer probe read-back length mismatch');
      }
      if (await sha256Hex(stored) !== await sha256Hex(bytes)) {
        throw new Error('backup writer probe read-back digest mismatch');
      }
      checks.read_back = true;
      if (!(await this.listIds('probes', '', signal)).includes(probeId)) {
        throw new Error('backup writer probe is missing from listing');
      }
      checks.listing = true;
      await this.deleteUrl(cleanup, signal);
      cleanup = undefined;
      if (
        await this.hasKey(key, signal) ||
        (this.b2 && (await this.b2Versions(key, signal)).length)
      ) {
        throw new Error('backup writer probe survived deletion');
      }
      checks.delete = true;
    } finally {
      if (cleanup && !signal.aborted) {
        await this.deleteUrl(cleanup, signal).catch(() => {});
      }
    }
  }
}
