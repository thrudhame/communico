import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from '@std/assert';
// @ts-types="../api/engine/backup/automated/ssh2.d.ts"
import {
  type Attributes,
  Server,
  type ServerConnection,
  type SFTPWrapper,
  utils,
} from 'ssh2';
import {
  generateWriterKeyPair,
  signCommitRecord,
  signRetentionRecord,
  type WriterKeyPair,
} from '#engine/backup/automated/kit.ts';
import {
  sweepUnreachableObjects,
} from '#engine/backup/automated/repository.ts';
import {
  joinSftpPath,
  matchesPinnedHostKey,
  normalizeHostKeyFingerprint,
  SftpBackupAdapter,
} from '#engine/backup/automated/sftp-adapter.ts';
import { Buffer } from 'node:buffer';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer, type Socket } from 'node:net';

const { OPEN_MODE, STATUS_CODE } = utils.sftp;
const rootPath = '/srv/backup';
const username = 'backup-user';
const password = 'sftp-password-secret';
const passphrase = 'sftp-private-key-passphrase';

function makeRsaPrivateKey(): string {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    .export({ type: 'pkcs1', format: 'pem' }) as string;
}

function parsePrivateKey(privateKey: string) {
  const parsed = utils.parseKey(privateKey);
  if (parsed instanceof Error) throw parsed;
  return parsed;
}

const hostPrivateKey = makeRsaPrivateKey();
const hostPublicKey = parsePrivateKey(hostPrivateKey).getPublicSSH();
const hostFingerprint = createHash('sha256').update(hostPublicKey).digest(
  'hex',
);
const clientPrivateKey = makeRsaPrivateKey();
const clientPublicKey = parsePrivateKey(clientPrivateKey);

type Operation = {
  name: string;
  path: string;
  flags: number;
  destination?: string;
};

type FakeSftpOptions = {
  ignoreOpenDir?: boolean;
  ignoreSftpSetup?: boolean;
  omitFileModeInReaddir?: boolean;
};

type OpenHandle = {
  directory: boolean;
  path: string;
  readComplete: boolean;
};

function testBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = (index * 29 + 11) % 256;
  }
  return bytes;
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash <= 0 ? '/' : path.slice(0, slash);
}

async function withWaitDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('test wait deadline exceeded')),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([operation, expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function startBannerClosingServer() {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.end('SSH-2.0-CommunicoCloseFixture\r\n');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('banner-closing server has no TCP address');
  }
  return {
    port: address.port,
    async stop(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

async function startFakeSftp(options: FakeSftpOptions = {}) {
  const acceptedAuthMethods: string[] = [];
  const authenticationAttempts: string[] = [];
  const directories = new Set([rootPath]);
  const files = new Map<string, Uint8Array>();
  const handles = new Map<string, OpenHandle>();
  const modes = new Map<string, number>();
  const operations: Operation[] = [];
  const serverErrors: string[] = [];
  const clients: ServerConnection[] = [];
  let corruptNextRead = false;
  let failWrite = false;
  let nextHandle = 0;

  function record(
    name: string,
    path: string,
    flags = 0,
    destination?: string,
  ): void {
    operations.push({ name, path, flags, destination });
  }

  function attributes(path: string): Attributes {
    const bytes = files.get(path);
    if (bytes !== undefined) {
      return {
        mode: 0o100000 | (modes.get(path) ?? 0o600),
        uid: 0,
        gid: 0,
        size: bytes.length,
        atime: 0,
        mtime: 0,
      };
    }
    return {
      mode: 0o040700,
      uid: 0,
      gid: 0,
      size: 0,
      atime: 0,
      mtime: 0,
    };
  }

  function installSftpHandlers(sftp: SFTPWrapper): void {
    function handleKey(handle: Buffer): string {
      return handle.toString('hex');
    }

    function newHandle(path: string, directory: boolean): Buffer {
      const handle = Buffer.from(String(nextHandle++));
      handles.set(handleKey(handle), {
        directory,
        path,
        readComplete: false,
      });
      return handle;
    }

    function sendStat(reqId: number, path: string): void {
      if (!files.has(path) && !directories.has(path)) {
        sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE, 'No such file');
        return;
      }
      sftp.attrs(reqId, attributes(path));
    }

    sftp.on('OPEN', (reqId, path, flags, attrs) => {
      record('OPEN', path, flags);
      if (path === rootPath + '/objects/failure') {
        const detail = [password, passphrase, clientPrivateKey].join(' ');
        sftp.status(reqId, STATUS_CODE.FAILURE, 'upstream rejected ' + detail);
        return;
      }
      const writable = (flags & OPEN_MODE.WRITE) !== 0;
      if (writable) {
        if ((flags & OPEN_MODE.EXCL) === 0) {
          sftp.status(reqId, STATUS_CODE.FAILURE, 'Exclusive open required');
          return;
        }
        if (files.has(path)) {
          sftp.status(reqId, STATUS_CODE.FAILURE, 'File already exists');
          return;
        }
        if (!directories.has(parentPath(path))) {
          sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE, 'No such directory');
          return;
        }
        files.set(path, new Uint8Array());
        modes.set(path, (attrs.mode ?? 0o600) & 0o777);
      } else if (!files.has(path)) {
        sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE, 'No such file');
        return;
      }
      sftp.handle(reqId, newHandle(path, false));
    });

    sftp.on('WRITE', (reqId, handle, offset, data) => {
      record('WRITE', '', 0);
      const open = handles.get(handleKey(handle));
      const stored = open === undefined ? undefined : files.get(open.path);
      if (open === undefined || stored === undefined) {
        sftp.status(reqId, STATUS_CODE.FAILURE, 'Invalid file handle');
        return;
      }
      if (failWrite) {
        failWrite = false;
        sftp.status(reqId, STATUS_CODE.FAILURE, 'Injected write failure');
        return;
      }
      const updated = new Uint8Array(
        Math.max(stored.length, offset + data.length),
      );
      updated.set(stored);
      updated.set(data, offset);
      files.set(open.path, updated);
      sftp.status(reqId, STATUS_CODE.OK);
    });

    sftp.on('READ', (reqId, handle, offset, length) => {
      record('READ', '', 0);
      const open = handles.get(handleKey(handle));
      const stored = open === undefined ? undefined : files.get(open.path);
      if (open === undefined || stored === undefined) {
        sftp.status(reqId, STATUS_CODE.FAILURE, 'Invalid file handle');
        return;
      }
      if (offset >= stored.length) {
        sftp.status(reqId, STATUS_CODE.EOF);
        return;
      }
      const chunk = Buffer.from(stored.subarray(offset, offset + length));
      if (corruptNextRead && chunk.length > 0) {
        corruptNextRead = false;
        chunk[0] ^= 1;
      }
      sftp.data(reqId, chunk);
    });

    sftp.on('FSTAT', (reqId, handle) => {
      record('FSTAT', '', 0);
      const open = handles.get(handleKey(handle));
      if (open === undefined) {
        sftp.status(reqId, STATUS_CODE.FAILURE, 'Invalid file handle');
        return;
      }
      sendStat(reqId, open.path);
    });

    sftp.on('STAT', (reqId, path) => {
      record('STAT', path);
      sendStat(reqId, path);
    });

    sftp.on('LSTAT', (reqId, path) => {
      record('LSTAT', path);
      sendStat(reqId, path);
    });

    sftp.on('MKDIR', (reqId, path) => {
      record('MKDIR', path);
      if (directories.has(path) || files.has(path)) {
        sftp.status(reqId, STATUS_CODE.FAILURE, 'File already exists');
        return;
      }
      if (!directories.has(parentPath(path))) {
        sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE, 'No such directory');
        return;
      }
      directories.add(path);
      sftp.status(reqId, STATUS_CODE.OK);
    });

    sftp.on('OPENDIR', (reqId, path) => {
      record('OPENDIR', path);
      if (options.ignoreOpenDir) return;
      if (!directories.has(path)) {
        sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE, 'No such directory');
        return;
      }
      sftp.handle(reqId, newHandle(path, true));
    });

    sftp.on('READDIR', (reqId, handle) => {
      record('READDIR', '', 0);
      const open = handles.get(handleKey(handle));
      if (open === undefined || !open.directory) {
        sftp.status(reqId, STATUS_CODE.FAILURE, 'Invalid directory handle');
        return;
      }
      if (open.readComplete) {
        sftp.status(reqId, STATUS_CODE.EOF);
        return;
      }
      open.readComplete = true;
      const prefix = open.path.endsWith('/') ? open.path : open.path + '/';
      const names = [...files.keys()]
        .filter((path) => parentPath(path) === open.path)
        .map((path) => {
          const attrs = attributes(path);
          return {
            filename: path.slice(prefix.length),
            longname: '',
            attrs: options.omitFileModeInReaddir
              ? { ...attrs, mode: 0 }
              : attrs,
          };
        })
        .sort((left, right) => left.filename.localeCompare(right.filename));
      sftp.name(reqId, names);
    });

    sftp.on('RENAME', (reqId, oldPath, newPath) => {
      record('RENAME', oldPath, 0, newPath);
      const bytes = files.get(oldPath);
      if (bytes === undefined) {
        sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE, 'No such file');
        return;
      }
      // SFTP v3 rename must not overwrite an existing destination.
      if (files.has(newPath) || directories.has(newPath)) {
        sftp.status(reqId, STATUS_CODE.FAILURE, 'File already exists');
        return;
      }
      if (!directories.has(parentPath(newPath))) {
        sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE, 'No such directory');
        return;
      }
      files.delete(oldPath);
      files.set(newPath, bytes);
      modes.set(newPath, modes.get(oldPath) ?? 0o600);
      modes.delete(oldPath);
      sftp.status(reqId, STATUS_CODE.OK);
    });

    sftp.on('REMOVE', (reqId, path) => {
      record('REMOVE', path);
      if (!files.delete(path)) {
        sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE, 'No such file');
        return;
      }
      modes.delete(path);
      sftp.status(reqId, STATUS_CODE.OK);
    });

    sftp.on('CLOSE', (reqId, handle) => {
      record('CLOSE', '', 0);
      if (!handles.delete(handleKey(handle))) {
        sftp.status(reqId, STATUS_CODE.FAILURE, 'Invalid handle');
        return;
      }
      sftp.status(reqId, STATUS_CODE.OK);
    });
  }

  const server = new Server({ hostKeys: [hostPrivateKey] }, (client) => {
    clients.push(client);
    client.on('error', (error) => serverErrors.push(error.message));
    client.on('authentication', (context) => {
      authenticationAttempts.push(context.method);
      if (context.username !== username) {
        context.reject();
        return;
      }
      if (context.method === 'password') {
        if (context.password !== password) {
          context.reject();
          return;
        }
        acceptedAuthMethods.push('password');
        context.accept();
        return;
      }
      if (context.method === 'publickey') {
        const hashAlgo = (context as typeof context & {
          hashAlgo?: string;
        }).hashAlgo;
        const wrongKey = context.key.algo !== clientPublicKey.type ||
          !context.key.data.equals(clientPublicKey.getPublicSSH());
        const badSignature = context.signature !== undefined &&
          (context.blob === undefined ||
            !clientPublicKey.verify(
              context.blob,
              context.signature,
              hashAlgo,
            ));
        if (wrongKey || badSignature) {
          context.reject();
          return;
        }
        if (context.signature !== undefined) {
          acceptedAuthMethods.push('publickey');
        }
        context.accept();
        return;
      }
      context.reject();
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (accept) => {
          if (options.ignoreSftpSetup) return;
          installSftpHandlers(accept());
        });
      });
    });
  });

  server.on('error', (error) => serverErrors.push(error.message));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('fake SFTP server has no TCP address');
  }

  return {
    acceptedAuthMethods,
    authenticationAttempts,
    operations,
    port: address.port,
    serverErrors,
    modeFor(path: string): number | undefined {
      return modes.get(path);
    },
    hasFile(path: string): boolean {
      return files.has(path);
    },
    failNextWrite(): void {
      failWrite = true;
    },
    probeCount(): number {
      return [...files.keys()].filter((path) =>
        path.startsWith(rootPath + '/probes/')
      ).length;
    },
    async stop(): Promise<void> {
      for (const client of clients) client.end();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
    tamperNextRead(): void {
      corruptNextRead = true;
    },
    writeCount(): number {
      return operations.filter((operation) =>
        operation.name === 'MKDIR' || operation.name === 'REMOVE' ||
        operation.name === 'WRITE' ||
        (operation.name === 'OPEN' &&
          (operation.flags & OPEN_MODE.WRITE) !== 0)
      ).length;
    },
  };
}

async function makeCommit(writer: WriterKeyPair, pointId: string) {
  return await signCommitRecord({
    format: 1,
    repositoryId: 'repository-sftp-test',
    role: 'home',
    writerKeyId: writer.keyId,
    sequence: 1,
    cutAt: '2026-12-28T12:00:00.000Z',
    recipient: 'age1testrecipient',
    manifestObjectId: pointId + '-manifest',
    manifestSha256: 'a'.repeat(64),
    inventoryRootId: pointId + '-inventory',
    inventoryRootSha256: 'b'.repeat(64),
    referencedObjectIds: ['live-chunk'],
  }, writer.privateKeyPkcs8B64);
}

Deno.test('SFTP fingerprint and path helpers validate input', () => {
  const base64 = createHash('sha256').update(hostPublicKey).digest('base64')
    .replace(/=+$/, '');
  const base64Pin = 'SHA256:' + base64;
  assertEquals(normalizeHostKeyFingerprint(base64Pin), hostFingerprint);
  assertEquals(
    normalizeHostKeyFingerprint(hostFingerprint.toUpperCase()),
    hostFingerprint,
  );
  assert(matchesPinnedHostKey(hostFingerprint.toUpperCase(), base64Pin));
  assert(matchesPinnedHostKey(base64Pin, hostFingerprint));
  assert(matchesPinnedHostKey(base64, hostFingerprint));
  assert(
    matchesPinnedHostKey(
      Buffer.from(hostFingerprint, 'hex'),
      base64Pin,
    ),
  );
  assertFalse(matchesPinnedHostKey('00'.repeat(32), hostFingerprint));
  assertFalse(matchesPinnedHostKey('not-a-digest', hostFingerprint));
  assertThrows(() => normalizeHostKeyFingerprint(''), RangeError);
  assertThrows(() => normalizeHostKeyFingerprint('SHA256:bad'), RangeError);

  assertEquals(
    joinSftpPath('/srv/backups/', 'objects', 'object-id'),
    '/srv/backups/objects/object-id',
  );
  assertEquals(
    joinSftpPath('relative/./backups/', 'commits', 'point.json'),
    'relative/backups/commits/point.json',
  );
  assertThrows(
    () => joinSftpPath('/srv/backups', '../escape'),
    Error,
    'invalid SFTP path segment',
  );
  assertThrows(
    () => joinSftpPath('/srv/backups', 'nested/object'),
    Error,
    'invalid SFTP path segment',
  );
});

Deno.test('SFTP adapter pins the host key before authentication', async () => {
  const fake = await startFakeSftp();
  try {
    const mismatched = new SftpBackupAdapter({
      host: '127.0.0.1',
      port: fake.port,
      username,
      password,
      hostKeySha256: '00'.repeat(32),
      rootPath,
      connectTimeoutMs: 5_000,
    });
    const error = await assertRejects(() => mismatched.listCommits(), Error);
    assertStringIncludes(error.message.toLowerCase(), 'verification failed');
    assertEquals(fake.authenticationAttempts, []);
    assertEquals(fake.writeCount(), 0);

    const adapter = new SftpBackupAdapter({
      host: '127.0.0.1',
      port: fake.port,
      username,
      password,
      hostKeySha256: hostFingerprint,
      rootPath,
      connectTimeoutMs: 5_000,
    });
    const report = await adapter.testReadOnly();
    assert(report.ok, report.detail);
    assertEquals(fake.authenticationAttempts.includes('password'), true);
    assertEquals(fake.writeCount(), 0);
  } finally {
    await fake.stop();
  }
});

Deno.test('SFTP adapter rejects a pre-authentication socket close', async () => {
  const fake = await startBannerClosingServer();
  try {
    const adapter = new SftpBackupAdapter({
      host: '127.0.0.1',
      port: fake.port,
      username,
      password,
      hostKeySha256: hostFingerprint,
      rootPath,
      connectTimeoutMs: 5_000,
    });
    await assertRejects(
      () => withWaitDeadline(adapter.listCommits(), 1_000),
      Error,
      'SFTP connection closed before setup completed',
    );
  } finally {
    await fake.stop();
  }
});

Deno.test('SFTP adapter enforces the operation deadline', async () => {
  const fake = await startFakeSftp({ ignoreOpenDir: true });
  try {
    const adapter = new SftpBackupAdapter({
      host: '127.0.0.1',
      port: fake.port,
      username,
      password,
      hostKeySha256: hostFingerprint,
      rootPath,
      connectTimeoutMs: 5_000,
      operationTimeoutMs: 500,
    });
    await assertRejects(
      () => withWaitDeadline(adapter.listCommits(), 5_000),
      Error,
      'SFTP operation timed out after 500 ms',
    );
    assertEquals(
      fake.operations.some((operation) => operation.name === 'OPENDIR'),
      true,
    );
  } finally {
    await fake.stop();
  }
});

Deno.test('SFTP adapter enforces the deadline during SFTP subsystem setup', async () => {
  const fake = await startFakeSftp({ ignoreSftpSetup: true });
  try {
    const adapter = new SftpBackupAdapter({
      host: '127.0.0.1',
      port: fake.port,
      username,
      password,
      hostKeySha256: hostFingerprint,
      rootPath,
      connectTimeoutMs: 5_000,
      operationTimeoutMs: 150,
    });
    await assertRejects(
      () => withWaitDeadline(adapter.listCommits(), 5_000),
      Error,
      'SFTP setup timed out after 150 ms',
    );
  } finally {
    await fake.stop();
  }
});

Deno.test('SFTP adapter fails closed when readdir omits file type mode', async () => {
  const fake = await startFakeSftp({ omitFileModeInReaddir: true });
  try {
    const adapter = new SftpBackupAdapter({
      host: '127.0.0.1',
      port: fake.port,
      username,
      password,
      hostKeySha256: hostFingerprint,
      rootPath,
      connectTimeoutMs: 5_000,
    });
    const writer = await generateWriterKeyPair();
    await adapter.publishCommit(
      'point-hidden',
      await makeCommit(writer, 'point-hidden'),
    );
    await assertRejects(
      () => adapter.listCommits(),
      Error,
      'missing file type mode',
    );
  } finally {
    await fake.stop();
  }
});

Deno.test('SFTP adapter removes failed staged commits before retry', async () => {
  const fake = await startFakeSftp();
  try {
    const adapter = new SftpBackupAdapter({
      host: '127.0.0.1',
      port: fake.port,
      username,
      password,
      hostKeySha256: hostFingerprint,
      rootPath,
      connectTimeoutMs: 5_000,
    });
    const writer = await generateWriterKeyPair();
    const commit = await makeCommit(writer, 'point-retry');
    const commitPath = rootPath + '/commits/point-retry.json';

    fake.failNextWrite();
    await assertRejects(
      () => adapter.publishCommit('point-retry', commit),
      Error,
      'Injected write failure',
    );

    const failedStagedOpen = fake.operations.find((operation) =>
      operation.name === 'OPEN' &&
      operation.path.startsWith(rootPath + '/staging/') &&
      (operation.flags & OPEN_MODE.WRITE) !== 0
    );
    assert(failedStagedOpen, 'commit was not written through staging');
    assertFalse(fake.hasFile(failedStagedOpen.path));
    assertFalse(fake.hasFile(commitPath));

    await adapter.publishCommit('point-retry', commit);
    assertEquals(await adapter.readCommit('point-retry'), commit);
    assert(fake.hasFile(commitPath));
    assertEquals(
      fake.operations.some((operation) =>
        operation.name === 'RENAME' && operation.destination === commitPath
      ),
      true,
    );
    const stagedPaths = fake.operations
      .filter((operation) =>
        operation.name === 'OPEN' &&
        operation.path.startsWith(rootPath + '/staging/')
      )
      .map((operation) => operation.path);
    for (const path of stagedPaths) assertFalse(fake.hasFile(path));
  } finally {
    await fake.stop();
  }
});

Deno.test('SFTP adapter: immutable I/O and reachability sweep', async () => {
  const fake = await startFakeSftp();
  try {
    const adapter = new SftpBackupAdapter({
      host: '127.0.0.1',
      port: fake.port,
      username,
      password,
      privateKey: clientPrivateKey,
      passphrase,
      hostKeySha256: hostFingerprint,
      rootPath,
      connectTimeoutMs: 5_000,
    });
    const writer = await generateWriterKeyPair();
    const liveObjectIds = [
      'point-live-manifest',
      'point-live-inventory',
      'live-chunk',
    ];
    const orphanObjectIds = ['orphan-a', 'orphan-b'];
    const objectIds = [...liveObjectIds, ...orphanObjectIds];
    const bytesById = new Map<string, Uint8Array>(
      objectIds.map((id, index): [string, Uint8Array] => [
        id,
        testBytes(index === 0 ? 70_000 : 96 + index),
      ]),
    );
    const firstId = objectIds[0];
    const receipt = await adapter.putObject(firstId, bytesById.get(firstId)!);
    assertEquals(receipt.id, firstId);
    assertEquals(receipt.size, bytesById.get(firstId)!.length);
    assert(/^[0-9a-f]{64}$/.test(receipt.sha256));
    assertEquals(fake.modeFor(rootPath + '/objects/' + firstId), 0o600);
    for (const id of objectIds.slice(1)) {
      await adapter.putObject(id, bytesById.get(id)!);
    }
    assertEquals(await adapter.listObjects(), objectIds.slice().sort());
    assertEquals(await adapter.getObject(firstId), bytesById.get(firstId));
    assert(await adapter.hasObject(firstId));
    assertFalse(await adapter.hasObject('missing'));
    await assertRejects(
      () => adapter.putObject(firstId, testBytes(1)),
      Deno.errors.AlreadyExists,
    );
    assertEquals(await adapter.getObject(firstId), bytesById.get(firstId));
    await assertRejects(
      () => adapter.putObject('../escape', testBytes(1)),
      Error,
      'invalid backup repository identifier',
    );

    const commit = await makeCommit(writer, 'point-live');
    await adapter.publishCommit('point-live', commit);
    assertEquals(await adapter.readCommit('point-live'), commit);
    assertEquals(await adapter.listCommits(), ['point-live']);
    await assertRejects(
      () => adapter.publishCommit('point-live', commit),
      Deno.errors.AlreadyExists,
    );
    const pin = await signRetentionRecord({
      format: 1,
      repositoryId: 'repository-sftp-test',
      writerKeyId: writer.keyId,
      action: 'pin',
      pointId: 'point-live',
      issuedAt: '2026-12-28T12:05:00.000Z',
    }, writer.privateKeyPkcs8B64);
    await adapter.publishRetirement('pin-live', pin);
    assertEquals(await adapter.listRetirements(), [
      { id: 'pin-live', record: pin },
    ]);
    const hold = {
      holdId: 'hold-live',
      pointIds: ['point-live'],
      createdAt: '2026-12-28T12:10:00.000Z',
    };
    await adapter.acquireHold(hold);
    assertEquals(await adapter.listHolds(), [hold]);
    await adapter.releaseHold(hold.holdId);
    assertEquals(await adapter.listHolds(), []);

    const writesBeforeReadOnly = fake.writeCount();
    const readOnly = await adapter.testReadOnly();
    assert(readOnly.ok, readOnly.detail);
    assertEquals(readOnly.mode, 'read_only');
    assert(Object.values(readOnly.checks).every(Boolean));
    assertEquals(fake.writeCount(), writesBeforeReadOnly);
    const writerReport = await adapter.testWriter();
    assert(writerReport.ok, writerReport.detail);
    assertEquals(writerReport.mode, 'writer');
    assert(Object.values(writerReport.checks).every(Boolean));
    assertEquals(fake.probeCount(), 0);

    const swept = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
    assertEquals(swept.skippedReason, undefined);
    assertEquals(swept.deletedObjectIds, orphanObjectIds);
    assertEquals(swept.keptObjectIds, liveObjectIds.slice().sort());
    assertEquals(swept.protectedPointIds, ['point-live']);
    for (const id of liveObjectIds) assert(await adapter.hasObject(id));
    for (const id of orphanObjectIds) assertFalse(await adapter.hasObject(id));

    fake.tamperNextRead();
    await assertRejects(
      () => adapter.putObject('tampered', testBytes(64)),
      Error,
      'read-back digest mismatch',
    );
    assertFalse(await adapter.hasObject('tampered'));
    const redacted = await assertRejects(
      () => adapter.getObject('failure'),
      Error,
    );
    assertFalse(redacted.message.includes(password));
    assertFalse(redacted.message.includes(clientPrivateKey));
    assertFalse(redacted.message.includes(passphrase));
    assertStringIncludes(redacted.message, '[redacted]');

    const keyAdapter = new SftpBackupAdapter({
      host: '127.0.0.1',
      port: fake.port,
      username,
      privateKey: clientPrivateKey,
      hostKeySha256: hostFingerprint,
      rootPath,
      connectTimeoutMs: 5_000,
    });
    assertEquals(await keyAdapter.getObject(firstId), bytesById.get(firstId));
    assert(fake.acceptedAuthMethods.includes('password'));
    assert(fake.acceptedAuthMethods.includes('publickey'));
    assertEquals(fake.serverErrors, []);
  } finally {
    await fake.stop();
  }
});
