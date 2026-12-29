// @ts-types="./ssh2.d.ts"
import {
  Client,
  type ConnectConfig,
  type FileEntryWithStats,
  type SFTPWrapper,
  type Stats,
} from 'ssh2';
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
import { Buffer } from 'node:buffer';
import { posix } from 'node:path';

export type SftpAdapterConfig = {
  id?: string;
  host: string;
  port?: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  hostKeySha256: string;
  rootPath: string;
  connectTimeoutMs?: number;
  operationTimeoutMs?: number;
};

type Directory =
  | 'objects'
  | 'commits'
  | 'retirements'
  | 'holds'
  | 'probes'
  | 'staging';

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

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

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error('invalid backup repository JSON');
  }
}

function errorCode(error: unknown): unknown {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return error.code;
  }
  return undefined;
}

function isNoSuchFile(error: unknown): boolean {
  const code = errorCode(error);
  return code === 2 || code === 'NO_SUCH_FILE' ||
    /no such file/i.test(errorDetail(error));
}

function isAlreadyExists(error: unknown): boolean {
  return /already exists|file exists/i.test(errorDetail(error));
}

export function normalizeHostKeyFingerprint(value: string): string {
  const fingerprint = value.trim();
  if (/^[0-9A-Fa-f]{64}$/.test(fingerprint)) {
    return fingerprint.toLowerCase();
  }
  const match = /^SHA256:([A-Za-z0-9+/]{43}=?)$/.exec(fingerprint);
  if (match === null) {
    throw new RangeError('invalid SHA-256 host key fingerprint');
  }
  try {
    const binary = atob(match[1]);
    const bytes = Uint8Array.from(
      binary,
      (character) => character.charCodeAt(0),
    );
    if (bytes.length !== 32) throw new Error('wrong digest length');
    return hex(bytes);
  } catch {
    throw new RangeError('invalid SHA-256 host key fingerprint');
  }
}

export function matchesPinnedHostKey(
  presentedHash: Uint8Array | string,
  pinned: string,
): boolean {
  let presented: string;
  if (typeof presentedHash === 'string') {
    try {
      presented = normalizeHostKeyFingerprint(presentedHash);
    } catch {
      try {
        presented = normalizeHostKeyFingerprint(
          'SHA256:' + presentedHash,
        );
      } catch {
        return false;
      }
    }
  } else {
    if (presentedHash.length !== 32) return false;
    presented = hex(presentedHash);
  }
  const expected = normalizeHostKeyFingerprint(pinned);
  let difference = 0;
  for (let index = 0; index < expected.length; index++) {
    difference |= presented.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

export function joinSftpPath(rootPath: string, ...segments: string[]): string {
  if (
    typeof rootPath !== 'string' || rootPath.trim() === '' ||
    rootPath.includes('\0')
  ) {
    throw new Error('invalid SFTP root path');
  }
  for (const segment of segments) {
    if (
      typeof segment !== 'string' || segment === '' || segment === '.' ||
      segment === '..' || segment.includes('/') || segment.includes('\\') ||
      segment.includes('\0')
    ) {
      throw new Error('invalid SFTP path segment');
    }
  }
  return posix.join(posix.normalize(rootPath), ...segments);
}

export class SftpBackupAdapter implements BackupDestinationAdapter {
  readonly id: string;
  private readonly config: SftpAdapterConfig;
  private readonly ensuredCollections = new Set<Directory>();
  private readonly hostKeySha256: string;
  private readonly operationTimeoutMs: number;
  private readonly port: number;
  private readonly rootPath: string;

  constructor(config: SftpAdapterConfig) {
    if (
      typeof config.host !== 'string' || config.host.trim() === '' ||
      typeof config.username !== 'string' || config.username.trim() === '' ||
      (config.password === undefined || config.password === '') &&
        (config.privateKey === undefined || config.privateKey === '')
    ) {
      throw new Error('invalid SFTP adapter configuration');
    }
    this.hostKeySha256 = normalizeHostKeyFingerprint(config.hostKeySha256);
    this.rootPath = joinSftpPath(config.rootPath);
    this.port = config.port ?? 22;
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
      throw new Error('invalid SFTP port');
    }
    if (
      config.connectTimeoutMs !== undefined &&
      (!Number.isFinite(config.connectTimeoutMs) ||
        config.connectTimeoutMs <= 0)
    ) {
      throw new Error('invalid SFTP connection timeout');
    }
    if (
      config.operationTimeoutMs !== undefined &&
      (!Number.isFinite(config.operationTimeoutMs) ||
        config.operationTimeoutMs <= 0)
    ) {
      throw new Error('invalid SFTP operation timeout');
    }
    this.operationTimeoutMs = config.operationTimeoutMs ?? 30_000;
    this.config = { ...config };
    this.id = config.id ?? 'sftp:' + config.host + ':' + this.port +
        this.rootPath;
  }

  private get secrets(): string[] {
    return [
      this.config.password ?? '',
      this.config.privateKey ?? '',
      this.config.passphrase ?? '',
    ];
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

  private filePath(directory: Directory, id: string, suffix = ''): string {
    assertValidId(id);
    return joinSftpPath(this.rootPath, directory, id + suffix);
  }

  private connectConfig(): ConnectConfig {
    return {
      host: this.config.host,
      port: this.port,
      username: this.config.username,
      password: this.config.password,
      privateKey: this.config.privateKey,
      passphrase: this.config.passphrase,
      hostHash: 'sha256',
      hostVerifier: (hash: Buffer | string) =>
        matchesPinnedHostKey(hash, this.hostKeySha256),
      readyTimeout: this.config.connectTimeoutMs ?? 20_000,
    };
  }

  private async withSftp<T>(
    operation: (sftp: SFTPWrapper) => Promise<T>,
  ): Promise<T> {
    const client = new Client();
    let setupComplete = false;
    let closed = false;
    let reportError: (error: Error) => void = () => {};
    const errored = new Promise<never>((_resolve, reject) => {
      reportError = (error) => reject(error);
    });
    const reportClose = () => {
      reportError(
        new Error(
          setupComplete
            ? 'SFTP connection closed during operation'
            : 'SFTP connection closed before setup completed',
        ),
      );
    };
    const onClose = () => {
      closed = true;
      reportClose();
    };
    client.on('error', reportError);
    client.on('end', reportClose);
    client.on('close', onClose);
    let readyListener: () => void = () => {};
    let setupTimer: ReturnType<typeof setTimeout> | undefined;
    let operationTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const setupExpired = Promise.withResolvers<never>();
    const operationExpired = Promise.withResolvers<never>();
    // Prevent unhandled rejections if another race branch settles first.
    errored.catch(() => {});
    setupExpired.promise.catch(() => {});
    operationExpired.promise.catch(() => {});
    try {
      const connected = new Promise<SFTPWrapper>((resolve, reject) => {
        readyListener = () => {
          setupTimer = setTimeout(() => {
            timedOut = true;
            setupExpired.reject(
              new Error(
                `SFTP setup timed out after ${this.operationTimeoutMs} ms`,
              ),
            );
            client.destroy();
          }, this.operationTimeoutMs);
          client.sftp((error, sftp) => {
            if (setupTimer !== undefined) {
              clearTimeout(setupTimer);
              setupTimer = undefined;
            }
            if (error) reject(error);
            else {
              setupComplete = true;
              resolve(sftp);
            }
          });
        };
        client.once('ready', readyListener);
        client.connect(this.connectConfig());
      });
      connected.catch(() => {});
      const sftp = await Promise.race([
        connected,
        errored,
        setupExpired.promise,
      ]);
      operationTimer = setTimeout(() => {
        timedOut = true;
        operationExpired.reject(
          new Error(
            `SFTP operation timed out after ${this.operationTimeoutMs} ms`,
          ),
        );
        client.destroy();
      }, this.operationTimeoutMs);
      return await Promise.race([
        operation(sftp),
        errored,
        operationExpired.promise,
      ]);
    } finally {
      if (setupTimer !== undefined) clearTimeout(setupTimer);
      if (operationTimer !== undefined) clearTimeout(operationTimer);
      if (!closed) {
        const ignoreShutdownError = () => {};
        client.on('error', ignoreShutdownError);
        client.once('close', () => {
          client.removeListener('error', ignoreShutdownError);
        });
      }
      client.removeListener('error', reportError);
      client.removeListener('end', reportClose);
      client.removeListener('close', onClose);
      client.removeListener('ready', readyListener);
      if (timedOut) client.destroy();
      else client.end();
    }
  }

  private openFile(sftp: SFTPWrapper, path: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      sftp.open(path, 'wx', { mode: 0o600 }, (error, handle) => {
        if (error) reject(error);
        else resolve(handle);
      });
    });
  }

  private writeChunk(
    sftp: SFTPWrapper,
    handle: Buffer,
    bytes: Buffer,
    position: number,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      sftp.write(
        handle,
        bytes,
        0,
        bytes.length,
        position,
        (error?: Error | null, written?: number) => {
          if (error) reject(error);
          else if (written === undefined) {
            reject(new Error('SFTP write returned no byte count'));
          } else resolve(written);
        },
      );
    });
  }

  private closeFile(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      sftp.close(handle, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private readFile(sftp: SFTPWrapper, path: string): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      sftp.readFile(path, (error, bytes) => {
        if (error) reject(error);
        else resolve(new Uint8Array(bytes));
      });
    });
  }

  private mkdir(sftp: SFTPWrapper, path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      sftp.mkdir(path, { mode: 0o700 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private stat(sftp: SFTPWrapper, path: string): Promise<Stats> {
    return new Promise((resolve, reject) => {
      sftp.stat(path, (error, stats) => {
        if (error) reject(error);
        else resolve(stats);
      });
    });
  }

  private lstat(sftp: SFTPWrapper, path: string): Promise<Stats> {
    return new Promise((resolve, reject) => {
      sftp.lstat(path, (error, stats) => {
        if (error) reject(error);
        else resolve(stats);
      });
    });
  }

  private readdir(
    sftp: SFTPWrapper,
    path: string,
  ): Promise<FileEntryWithStats[]> {
    return new Promise((resolve, reject) => {
      sftp.readdir(path, (error, entries) => {
        if (error) reject(error);
        else resolve(entries);
      });
    });
  }

  private unlink(sftp: SFTPWrapper, path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      sftp.unlink(path, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private rename(
    sftp: SFTPWrapper,
    oldPath: string,
    newPath: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      sftp.rename(oldPath, newPath, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private async ensureCollection(
    sftp: SFTPWrapper,
    directory: Directory,
  ): Promise<void> {
    if (this.ensuredCollections.has(directory)) return;
    const path = joinSftpPath(this.rootPath, directory);
    try {
      await this.mkdir(sftp, path);
    } catch (error) {
      try {
        const stats = await this.stat(sftp, path);
        if (!stats.isDirectory()) throw error;
      } catch {
        throw error;
      }
    }
    this.ensuredCollections.add(directory);
  }

  private async writeOnce(
    sftp: SFTPWrapper,
    path: string,
    bytes: Uint8Array,
    onOpen?: () => void,
  ): Promise<void> {
    let handle: Buffer;
    try {
      handle = await this.openFile(sftp, path);
      onOpen?.();
    } catch (error) {
      if (isAlreadyExists(error)) {
        throw new Deno.errors.AlreadyExists(
          'backup repository file already exists',
        );
      }
      try {
        await this.lstat(sftp, path);
      } catch {
        throw error;
      }
      throw new Deno.errors.AlreadyExists(
        'backup repository file already exists',
      );
    }
    const buffer = Buffer.from(bytes);
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const chunk = buffer.subarray(offset);
        const written = await this.writeChunk(sftp, handle, chunk, offset);
        if (written <= 0) throw new Error('short backup repository write');
        offset += written;
      }
    } finally {
      await this.closeFile(sftp, handle);
    }
  }

  private async readVerified(
    sftp: SFTPWrapper,
    path: string,
    expected: Uint8Array,
    verify?: (stored: Uint8Array) => void,
  ): Promise<string> {
    const stored = await this.readFile(sftp, path);
    if (stored.length !== expected.length) {
      throw new Error('backup object read-back length mismatch');
    }
    const [expectedDigest, storedDigest] = await Promise.all([
      sha256Hex(expected),
      sha256Hex(stored),
    ]);
    if (expectedDigest !== storedDigest) {
      throw new Error('backup object read-back digest mismatch');
    }
    verify?.(stored);
    return storedDigest;
  }

  private async writeVerified(
    sftp: SFTPWrapper,
    path: string,
    bytes: Uint8Array,
    verify?: (stored: Uint8Array) => void,
  ): Promise<string> {
    await this.ensureCollection(sftp, 'staging');
    if (await this.hasPath(sftp, path)) {
      throw new Deno.errors.AlreadyExists(
        'backup repository file already exists',
      );
    }
    const stagingPath = joinSftpPath(
      this.rootPath,
      'staging',
      crypto.randomUUID(),
    );
    let ownsStaging = false;
    try {
      await this.writeOnce(sftp, stagingPath, bytes, () => {
        ownsStaging = true;
      });
      const digest = await this.readVerified(
        sftp,
        stagingPath,
        bytes,
        verify,
      );
      if (await this.hasPath(sftp, path)) {
        throw new Deno.errors.AlreadyExists(
          'backup repository file already exists',
        );
      }
      try {
        // SFTP v3 rename rejects an existing destination; never replace it.
        await this.rename(sftp, stagingPath, path);
      } catch (error) {
        if (isAlreadyExists(error) || await this.hasPath(sftp, path)) {
          throw new Deno.errors.AlreadyExists(
            'backup repository file already exists',
          );
        }
        throw error;
      }
      ownsStaging = false;
      return digest;
    } finally {
      if (ownsStaging) await this.unlink(sftp, stagingPath).catch(() => {});
    }
  }

  private async readJson(sftp: SFTPWrapper, path: string): Promise<unknown> {
    return parseJson(await this.readFile(sftp, path));
  }

  private async writeJson(
    sftp: SFTPWrapper,
    directory: Directory,
    id: string,
    value: unknown,
  ): Promise<void> {
    const path = this.filePath(directory, id, '.json');
    const bytes = encoder.encode(canonicalJson(value));
    await this.ensureCollection(sftp, directory);
    await this.writeVerified(sftp, path, bytes, (stored) => {
      const storedJson = parseJson(stored);
      if (canonicalJson(storedJson) !== canonicalJson(value)) {
        throw new Error('backup repository JSON read-back mismatch');
      }
    });
  }

  private async listIds(
    sftp: SFTPWrapper,
    directory: Directory,
    suffix = '',
  ): Promise<string[]> {
    let entries: FileEntryWithStats[];
    try {
      entries = await this.readdir(
        sftp,
        joinSftpPath(this.rootPath, directory),
      );
    } catch (error) {
      if (isNoSuchFile(error)) return [];
      throw error;
    }
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.filename === '.' || entry.filename === '..') continue;
      if (!entry.filename.endsWith(suffix)) continue;
      if (
        typeof entry.attrs?.mode !== 'number' ||
        (entry.attrs.mode & 0o170000) === 0
      ) {
        throw new Error('SFTP directory entry is missing file type mode');
      }
      if (!entry.attrs.isFile()) continue;
      const id = entry.filename.slice(
        0,
        entry.filename.length - suffix.length,
      );
      assertValidId(id);
      ids.push(id);
    }
    return ids.sort();
  }

  private async hasPath(sftp: SFTPWrapper, path: string): Promise<boolean> {
    try {
      const stats = await this.lstat(sftp, path);
      if (!stats.isFile()) {
        throw new Error('backup object is not a regular file');
      }
      return true;
    } catch (error) {
      if (isNoSuchFile(error)) return false;
      throw error;
    }
  }

  async putObject(id: string, bytes: Uint8Array): Promise<ObjectReceipt> {
    return await this.guard(() =>
      this.withSftp(async (sftp) => {
        const path = this.filePath('objects', id);
        await this.ensureCollection(sftp, 'objects');
        return {
          id,
          size: bytes.length,
          sha256: await this.writeVerified(sftp, path, bytes),
        };
      })
    );
  }

  async getObject(id: string): Promise<Uint8Array> {
    return await this.guard(() =>
      this.withSftp((sftp) => this.readFile(sftp, this.filePath('objects', id)))
    );
  }

  async hasObject(id: string): Promise<boolean> {
    return await this.guard(() =>
      this.withSftp((sftp) => this.hasPath(sftp, this.filePath('objects', id)))
    );
  }

  async listObjects(): Promise<string[]> {
    return await this.guard(() =>
      this.withSftp((sftp) => this.listIds(sftp, 'objects'))
    );
  }

  async deleteObject(id: string): Promise<void> {
    await this.guard(() =>
      this.withSftp((sftp) => this.unlink(sftp, this.filePath('objects', id)))
    );
  }

  async publishCommit(
    pointId: string,
    record: SignedCommitRecord,
  ): Promise<void> {
    await this.guard(() =>
      this.withSftp((sftp) => this.writeJson(sftp, 'commits', pointId, record))
    );
  }

  async readCommit(pointId: string): Promise<SignedCommitRecord> {
    return await this.guard(() =>
      this.withSftp(async (sftp) =>
        await this.readJson(
          sftp,
          this.filePath('commits', pointId, '.json'),
        ) as SignedCommitRecord
      )
    );
  }

  async listCommits(): Promise<string[]> {
    return await this.guard(() =>
      this.withSftp((sftp) => this.listIds(sftp, 'commits', '.json'))
    );
  }

  async publishRetirement(
    recordId: string,
    record: SignedRetentionRecord,
  ): Promise<void> {
    await this.guard(() =>
      this.withSftp((sftp) =>
        this.writeJson(sftp, 'retirements', recordId, record)
      )
    );
  }

  async listRetirements(): Promise<
    { id: string; record: SignedRetentionRecord }[]
  > {
    return await this.guard(() =>
      this.withSftp(async (sftp) => {
        const records: { id: string; record: SignedRetentionRecord }[] = [];
        for (const id of await this.listIds(sftp, 'retirements', '.json')) {
          const record = await this.readJson(
            sftp,
            this.filePath('retirements', id, '.json'),
          ) as SignedRetentionRecord;
          records.push({ id, record });
        }
        return records;
      })
    );
  }

  async acquireHold(hold: HoldRecord): Promise<void> {
    await this.guard(() =>
      this.withSftp(async (sftp) => {
        validateHold(hold);
        await this.writeJson(sftp, 'holds', hold.holdId, hold);
      })
    );
  }

  async releaseHold(holdId: string): Promise<void> {
    await this.guard(() =>
      this.withSftp((sftp) =>
        this.unlink(sftp, this.filePath('holds', holdId, '.json'))
      )
    );
  }

  async listHolds(): Promise<HoldRecord[]> {
    return await this.guard(() =>
      this.withSftp(async (sftp) => {
        const holds: HoldRecord[] = [];
        for (const id of await this.listIds(sftp, 'holds', '.json')) {
          const hold = await this.readJson(
            sftp,
            this.filePath('holds', id, '.json'),
          ) as HoldRecord;
          validateHold(hold, id);
          holds.push(hold);
        }
        return holds;
      })
    );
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
    const path = this.filePath('probes', probeId);
    const bytes = crypto.getRandomValues(new Uint8Array(64));
    try {
      return await this.withSftp(async (sftp) => {
        try {
          await this.ensureCollection(sftp, 'probes');
          await this.writeOnce(sftp, path, bytes);
          checks.write = true;
          await this.readVerified(sftp, path, bytes);
          checks.read_back = true;
          if (!(await this.listIds(sftp, 'probes')).includes(probeId)) {
            throw new Error('backup writer probe is missing from listing');
          }
          checks.listing = true;
          await this.unlink(sftp, path);
          if (await this.hasPath(sftp, path)) {
            throw new Error('backup writer probe survived deletion');
          }
          checks.delete = true;
          return { mode: 'writer' as const, ok: true, checks };
        } catch (error) {
          await this.unlink(sftp, path).catch(() => {});
          throw error;
        }
      });
    } catch (error) {
      return {
        mode: 'writer',
        ok: false,
        checks,
        detail: redact(errorDetail(error), this.secrets),
      };
    }
  }
}
