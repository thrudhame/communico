import { SaxesParser } from 'saxes';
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

export type WebDavAdapterConfig = {
  id?: string;
  baseUrl: string;
  username?: string;
  password?: string;
  bearerToken?: string;
  fetch?: typeof fetch;
};

type Directory = 'objects' | 'commits' | 'retirements' | 'holds' | 'probes';

const repositoryDirectories: readonly Directory[] = [
  'objects',
  'commits',
  'retirements',
  'holds',
  'probes',
];
const encoder = new TextEncoder();
const emptyBytes = new Uint8Array();

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function redact(message: string, secrets: readonly string[]): string {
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

function basicAuthorization(username: string, password: string): string {
  const bytes = encoder.encode(username + ':' + password);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return 'Basic ' + btoa(binary);
}

function decodedPathSegments(url: URL): string[] {
  return url.pathname.split('/').map((segment) => decodeURIComponent(segment));
}

function isHttp2xxStatus(status: string): boolean {
  return /^HTTP\/\d+\.\d+\s+2\d\d(?:\s|$)/i.test(status.trim());
}

function isHttp404Status(status: string): boolean {
  return /^HTTP\/\d+\.\d+\s+404(?:\s|$)/i.test(status.trim());
}

export function parseWebDavPropfindXml(xml: string): string[] {
  const hrefs: string[] = [];
  const stack: { uri: string; local: string }[] = [];
  let root: { uri: string; local: string } | null = null;
  let capture: {
    kind: 'href' | 'response-status' | 'propstat-status';
    depth: number;
    text: string;
  } | null = null;
  let responseStatus: string | null = null;
  let propstatStatuses: string[] = [];
  let statusError: string | null = null;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', () => {
    throw new Error('malformed WebDAV multistatus');
  });
  parser.on('opentag', (node) => {
    if (stack.length === 0) root = { uri: node.uri, local: node.local };
    const inMultistatus = stack.length >= 1 && stack[0].uri === 'DAV:' &&
      stack[0].local === 'multistatus';
    const inResponse = inMultistatus && stack.length >= 2 &&
      stack[1].uri === 'DAV:' && stack[1].local === 'response';
    if (
      inMultistatus && stack.length === 1 && node.uri === 'DAV:' &&
      node.local === 'response'
    ) {
      responseStatus = null;
      propstatStatuses = [];
    }
    stack.push({ uri: node.uri, local: node.local });
    if (inResponse && stack.length === 3 && node.uri === 'DAV:') {
      if (node.local === 'href') {
        capture = { kind: 'href', depth: stack.length, text: '' };
      } else if (node.local === 'status') {
        capture = { kind: 'response-status', depth: stack.length, text: '' };
      }
    } else if (
      inResponse && stack.length === 4 && stack[2].uri === 'DAV:' &&
      stack[2].local === 'propstat' && node.uri === 'DAV:' &&
      node.local === 'status'
    ) {
      capture = { kind: 'propstat-status', depth: stack.length, text: '' };
    }
  });
  const text = (value: string) => {
    if (capture !== null) capture.text += value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    const depth = stack.length;
    const closed = stack.pop();
    if (capture !== null && capture.depth === depth) {
      const value = capture.text.trim();
      if (capture.kind === 'href') hrefs.push(value);
      else if (capture.kind === 'response-status') responseStatus = value;
      else if (capture.kind === 'propstat-status') propstatStatuses.push(value);
      capture = null;
    }
    if (
      depth === 2 && closed !== undefined && closed.uri === 'DAV:' &&
      closed.local === 'response' && root?.uri === 'DAV:' &&
      root.local === 'multistatus' && statusError === null
    ) {
      if (responseStatus !== null && !isHttp2xxStatus(responseStatus)) {
        statusError = 'WebDAV multistatus response failed: ' + responseStatus;
      } else if (propstatStatuses.length > 0) {
        const failed = propstatStatuses.find((status) =>
          !isHttp2xxStatus(status) && !isHttp404Status(status)
        );
        if (failed !== undefined) {
          statusError = 'WebDAV multistatus propstat failed: ' + failed;
        } else if (!propstatStatuses.some(isHttp2xxStatus)) {
          statusError = 'WebDAV multistatus response has no successful status';
        }
      }
    }
  });
  try {
    parser.write(xml).close();
  } catch {
    throw new Error('invalid WebDAV multistatus XML');
  }
  if (
    root === null ||
    (root as { uri: string; local: string }).uri !== 'DAV:' ||
    (root as { uri: string; local: string }).local !== 'multistatus'
  ) {
    throw new Error('invalid WebDAV multistatus root element');
  }
  if (statusError !== null) throw new Error(statusError);
  return hrefs;
}

class WebDavHttpError extends Error {
  constructor(readonly status: number, method: string) {
    super('WebDAV ' + method + ' request failed with HTTP ' + status);
  }
}

export class WebDavBackupAdapter implements BackupDestinationAdapter {
  readonly id: string;
  private readonly baseUrl: URL;
  private readonly authorization?: string;
  private readonly password?: string;
  private readonly bearerToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly ensuredCollections = new Set<Directory>();

  constructor(config: WebDavAdapterConfig) {
    try {
      this.baseUrl = new URL(config.baseUrl);
    } catch {
      throw new Error('invalid WebDAV base URL');
    }
    if (
      (this.baseUrl.protocol !== 'http:' &&
        this.baseUrl.protocol !== 'https:') ||
      this.baseUrl.username !== '' || this.baseUrl.password !== '' ||
      this.baseUrl.search !== '' || this.baseUrl.hash !== ''
    ) {
      throw new Error('invalid WebDAV base URL');
    }
    if (!this.baseUrl.pathname.endsWith('/')) this.baseUrl.pathname += '/';
    const hasBasic = config.username !== undefined ||
      config.password !== undefined;
    if (
      (hasBasic &&
        (config.username === undefined || config.password === undefined)) ||
      (hasBasic && config.bearerToken !== undefined)
    ) {
      throw new Error('invalid WebDAV authentication configuration');
    }
    this.authorization = config.bearerToken !== undefined
      ? 'Bearer ' + config.bearerToken
      : hasBasic
      ? basicAuthorization(config.username!, config.password!)
      : undefined;
    this.password = config.password;
    this.bearerToken = config.bearerToken;
    this.fetchImpl = config.fetch ?? globalThis.fetch;
    this.id = config.id ?? 'webdav:' + this.baseUrl.origin +
        this.baseUrl.pathname;
  }

  private get secrets(): string[] {
    return [this.password ?? '', this.bearerToken ?? ''];
  }

  private async guard<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const message = redact(errorDetail(error), this.secrets);
      if (error instanceof Deno.errors.AlreadyExists) {
        throw new Deno.errors.AlreadyExists(message);
      }
      throw new Error(message);
    }
  }

  private fileUrl(directory: Directory, id: string, suffix = ''): URL {
    assertValidId(id);
    return new URL(
      directory + '/' + encodeURIComponent(id) + suffix,
      this.baseUrl,
    );
  }

  private collectionUrl(directory: Directory): URL {
    return new URL(directory + '/', this.baseUrl);
  }

  private async request(
    method: string,
    url: URL,
    bytes: Uint8Array = emptyBytes,
    headers = new Headers(),
    acceptedStatuses: number[] = [200],
  ): Promise<Response> {
    const requestHeaders = new Headers(headers);
    if (this.authorization !== undefined) {
      requestHeaders.set('authorization', this.authorization);
    }
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const response = await this.fetchImpl(url, {
      method,
      headers: requestHeaders,
      body: hasBody ? bytes as BodyInit : undefined,
      redirect: 'error',
    });
    if (!acceptedStatuses.includes(response.status)) {
      await response.body?.cancel();
      throw new WebDavHttpError(response.status, method);
    }
    return response;
  }

  private async ensureCollection(directory: Directory): Promise<void> {
    if (this.ensuredCollections.has(directory)) return;
    const response = await this.request(
      'MKCOL',
      this.collectionUrl(directory),
      emptyBytes,
      new Headers(),
      [201, 405],
    );
    await response.body?.cancel();
    this.ensuredCollections.add(directory);
  }

  private async ensureRepositoryCollections(): Promise<void> {
    for (const directory of repositoryDirectories) {
      await this.ensureCollection(directory);
    }
  }

  private async readUrl(url: URL): Promise<Uint8Array> {
    const response = await this.request('GET', url);
    return new Uint8Array(await response.arrayBuffer());
  }

  private async writeUrl(url: URL, bytes: Uint8Array): Promise<void> {
    await this.ensureRepositoryCollections();
    const response = await this.request(
      'PUT',
      url,
      bytes,
      new Headers({ 'If-None-Match': '*' }),
      [200, 201, 204, 412],
    );
    if (response.status === 412) {
      await response.body?.cancel();
      throw new Deno.errors.AlreadyExists('backup object already exists');
    }
    await response.body?.cancel();
  }

  private async writeVerified(url: URL, bytes: Uint8Array): Promise<string> {
    await this.writeUrl(url, bytes);
    const stored = await this.readUrl(url);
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

  private async deleteUrl(url: URL): Promise<void> {
    const response = await this.request(
      'DELETE',
      url,
      emptyBytes,
      new Headers(),
      [200, 202, 204],
    );
    await response.body?.cancel();
  }

  private async hasUrl(url: URL): Promise<boolean> {
    const response = await this.request(
      'HEAD',
      url,
      emptyBytes,
      new Headers(),
      [200, 404],
    );
    await response.body?.cancel();
    return response.status !== 404;
  }

  private async propfind(url: URL, depth: '0' | '1'): Promise<string[]> {
    const response = await this.request(
      'PROPFIND',
      url,
      emptyBytes,
      new Headers({ Depth: depth }),
      [207],
    );
    return parseWebDavPropfindXml(await response.text());
  }

  private async listIds(directory: Directory, suffix = ''): Promise<string[]> {
    const collection = this.collectionUrl(directory);
    let hrefs: string[];
    try {
      hrefs = await this.propfind(collection, '1');
    } catch (error) {
      if (
        (directory === 'holds' || directory === 'retirements') &&
        error instanceof WebDavHttpError && error.status === 404
      ) {
        return [];
      }
      throw error;
    }
    const collectionPrefix = decodedPathSegments(collection).slice(0, -1);
    const ids = new Set<string>();
    for (const href of hrefs) {
      const candidate = new URL(href, collection);
      if (candidate.origin !== collection.origin) {
        throw new Error('unexpected origin in WebDAV backup listing');
      }
      const candidateSegments = decodedPathSegments(candidate);
      if (
        candidateSegments.length < collectionPrefix.length ||
        !collectionPrefix.every((segment, index) =>
          candidateSegments[index] === segment
        )
      ) {
        continue;
      }
      const relativeSegments = candidateSegments.slice(
        collectionPrefix.length,
      );
      if (
        relativeSegments.length === 0 ||
        (relativeSegments.length === 1 && relativeSegments[0] === '')
      ) {
        continue;
      }
      if (relativeSegments.length !== 1) {
        throw new Error('unexpected entry in WebDAV backup listing');
      }
      const name = relativeSegments[0];
      if (!name.endsWith(suffix)) {
        throw new Error('unexpected entry in WebDAV backup listing');
      }
      const id = name.slice(0, name.length - suffix.length);
      assertValidId(id);
      ids.add(id);
    }
    return [...ids].sort();
  }

  private async readJsonUrl(url: URL): Promise<unknown> {
    return parseJson(new TextDecoder('utf-8', { fatal: true }).decode(
      await this.readUrl(url),
    ));
  }

  private async writeJson(
    directory: Directory,
    id: string,
    value: unknown,
  ): Promise<void> {
    const url = this.fileUrl(directory, id, '.json');
    await this.writeVerified(url, encoder.encode(canonicalJson(value)));
    const stored = await this.readJsonUrl(url);
    if (canonicalJson(stored) !== canonicalJson(value)) {
      throw new Error('backup repository JSON read-back mismatch');
    }
  }

  async putObject(id: string, bytes: Uint8Array): Promise<ObjectReceipt> {
    return await this.guard(async () => {
      const url = this.fileUrl('objects', id);
      return {
        id,
        size: bytes.length,
        sha256: await this.writeVerified(url, bytes),
      };
    });
  }

  async getObject(id: string): Promise<Uint8Array> {
    return await this.guard(() => this.readUrl(this.fileUrl('objects', id)));
  }

  async hasObject(id: string): Promise<boolean> {
    return await this.guard(() => this.hasUrl(this.fileUrl('objects', id)));
  }

  async listObjects(): Promise<string[]> {
    return await this.guard(() => this.listIds('objects'));
  }

  async deleteObject(id: string): Promise<void> {
    await this.guard(() => this.deleteUrl(this.fileUrl('objects', id)));
  }

  async publishCommit(
    pointId: string,
    record: SignedCommitRecord,
  ): Promise<void> {
    await this.guard(() => this.writeJson('commits', pointId, record));
  }

  async readCommit(pointId: string): Promise<SignedCommitRecord> {
    return await this.guard(async () =>
      await this.readJsonUrl(
        this.fileUrl('commits', pointId, '.json'),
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
        const record = await this.readJsonUrl(
          this.fileUrl('retirements', id, '.json'),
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
      this.deleteUrl(this.fileUrl('holds', holdId, '.json'))
    );
  }

  async listHolds(): Promise<HoldRecord[]> {
    return await this.guard(async () => {
      const holds: HoldRecord[] = [];
      for (const id of await this.listIds('holds', '.json')) {
        const hold = await this.readJsonUrl(
          this.fileUrl('holds', id, '.json'),
        ) as HoldRecord;
        validateHold(hold, id);
        holds.push(hold);
      }
      return holds;
    });
  }

  async testReadOnly(): Promise<CapabilityReport> {
    const checks = { root_readable: false, commit_listing: false };
    try {
      await this.propfind(this.baseUrl, '0');
      checks.root_readable = true;
      await this.listCommits();
      checks.commit_listing = true;
      return { mode: 'read_only', ok: true, checks };
    } catch (error) {
      return {
        mode: 'read_only',
        ok: false,
        checks,
        detail: redact(errorDetail(error), this.secrets),
      };
    }
  }

  async testWriter(): Promise<CapabilityReport> {
    const checks = {
      write: false,
      read_back: false,
      listing: false,
      delete: false,
    };
    const probeId = 'probe-' + crypto.randomUUID();
    const url = this.fileUrl('probes', probeId);
    const bytes = crypto.getRandomValues(new Uint8Array(64));
    try {
      await this.writeUrl(url, bytes);
      checks.write = true;
      const stored = await this.readUrl(url);
      if (stored.length !== bytes.length) {
        throw new Error('backup writer probe read-back length mismatch');
      }
      if (await sha256Hex(stored) !== await sha256Hex(bytes)) {
        throw new Error('backup writer probe read-back digest mismatch');
      }
      checks.read_back = true;
      if (!(await this.listIds('probes')).includes(probeId)) {
        throw new Error('backup writer probe is missing from listing');
      }
      checks.listing = true;
      await this.deleteUrl(url);
      if (await this.hasUrl(url)) {
        throw new Error('backup writer probe survived deletion');
      }
      checks.delete = true;
      return { mode: 'writer', ok: true, checks };
    } catch (error) {
      await this.deleteUrl(url).catch(() => {});
      return {
        mode: 'writer',
        ok: false,
        checks,
        detail: redact(errorDetail(error), this.secrets),
      };
    }
  }
}
