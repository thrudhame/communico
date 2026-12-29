import type { Buffer } from 'node:buffer';
import type { AddressInfo } from 'node:net';

export type ConnectConfig = {
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  privateKey?: string | Buffer;
  passphrase?: string;
  hostHash?: 'sha256' | 'md5';
  hostVerifier?: (hash: Buffer | string) => boolean;
  readyTimeout?: number;
};

export type Attributes = {
  mode: number;
  uid: number;
  gid: number;
  size: number;
  atime: number;
  mtime: number;
};

export type Stats = Attributes & {
  isFile(): boolean;
  isDirectory(): boolean;
};

export type FileEntryWithStats = {
  filename: string;
  longname: string;
  attrs: Stats;
};

export interface SFTPWrapper {
  open(
    path: string,
    flags: string,
    attrs: { mode?: number },
    cb: (err: Error | null | undefined, handle: Buffer) => void,
  ): void;
  write(
    handle: Buffer,
    buf: Buffer,
    offset: number,
    length: number,
    position: number,
    cb: (err?: Error | null, written?: number) => void,
  ): void;
  close(handle: Buffer, cb: (err?: Error | null) => void): void;
  readFile(
    path: string,
    cb: (err: Error | null | undefined, data: Buffer) => void,
  ): void;
  mkdir(
    path: string,
    attrs: { mode?: number },
    cb: (err?: Error | null) => void,
  ): void;
  stat(
    path: string,
    cb: (err: Error | null | undefined, stats: Stats) => void,
  ): void;
  lstat(
    path: string,
    cb: (err: Error | null | undefined, stats: Stats) => void,
  ): void;
  readdir(
    path: string,
    cb: (err: Error | null | undefined, list: FileEntryWithStats[]) => void,
  ): void;
  unlink(path: string, cb: (err?: Error | null) => void): void;
  rename(
    oldPath: string,
    newPath: string,
    cb: (err?: Error | null) => void,
  ): void;
  status(reqId: number, code: number, message?: string): void;
  handle(reqId: number, handle: Buffer): void;
  data(reqId: number, data: Buffer): void;
  attrs(reqId: number, attrs: Attributes): void;
  name(
    reqId: number,
    names: { filename: string; longname: string; attrs: Attributes }[],
  ): void;
  on(
    event: 'OPEN',
    listener: (
      reqId: number,
      path: string,
      flags: number,
      attrs: Partial<Attributes>,
    ) => void,
  ): this;
  on(
    event: 'WRITE',
    listener: (
      reqId: number,
      handle: Buffer,
      offset: number,
      data: Buffer,
    ) => void,
  ): this;
  on(
    event: 'READ',
    listener: (
      reqId: number,
      handle: Buffer,
      offset: number,
      length: number,
    ) => void,
  ): this;
  on(
    event: 'FSTAT' | 'READDIR' | 'CLOSE',
    listener: (reqId: number, handle: Buffer) => void,
  ): this;
  on(
    event: 'STAT' | 'LSTAT' | 'MKDIR' | 'OPENDIR' | 'REMOVE',
    listener: (reqId: number, path: string) => void,
  ): this;
  on(
    event: 'RENAME',
    listener: (reqId: number, oldPath: string, newPath: string) => void,
  ): this;
}

export class Client {
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'end' | 'close', listener: () => void): this;
  once(event: 'ready' | 'close', listener: () => void): this;
  removeListener(event: 'error', listener: (err: Error) => void): this;
  removeListener(event: 'end' | 'close' | 'ready', listener: () => void): this;
  sftp(cb: (err: Error | null | undefined, sftp: SFTPWrapper) => void): void;
  connect(config: ConnectConfig): this;
  end(): this;
  destroy(): this;
}

export type AuthContext =
  | {
    method: 'password';
    username: string;
    password: string;
    accept(): void;
    reject(): void;
  }
  | {
    method: 'publickey';
    username: string;
    key: { algo: string; data: Buffer };
    signature?: Buffer;
    blob?: Buffer;
    hashAlgo?: string;
    accept(): void;
    reject(): void;
  }
  | {
    method: 'none' | 'hostbased' | 'keyboard-interactive';
    username: string;
    accept(): void;
    reject(): void;
  };

export interface ServerSession {
  on(event: 'sftp', listener: (accept: () => SFTPWrapper) => void): this;
}

export interface ServerConnection {
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'authentication', listener: (ctx: AuthContext) => void): this;
  on(event: 'ready', listener: () => void): this;
  on(event: 'session', listener: (accept: () => ServerSession) => void): this;
  end(): this;
}

export class Server {
  constructor(
    config: { hostKeys: (string | Buffer)[] },
    listener: (client: ServerConnection) => void,
  );
  on(event: 'error', listener: (err: Error) => void): this;
  once(event: 'error', listener: (err: Error) => void): this;
  removeListener(event: 'error', listener: (err: Error) => void): this;
  listen(port: number, host: string, cb: () => void): this;
  address(): AddressInfo | string | null;
  close(cb?: (err?: Error) => void): this;
}

export interface ParsedKey {
  type: string;
  getPublicSSH(): Buffer;
  verify(data: Buffer, signature: Buffer, hashAlgo?: string): boolean;
}

export const utils: {
  parseKey(data: string | Buffer, passphrase?: string): ParsedKey | Error;
  sftp: {
    OPEN_MODE: { WRITE: number; CREAT: number; EXCL: number };
    STATUS_CODE: {
      OK: number;
      EOF: number;
      NO_SUCH_FILE: number;
      FAILURE: number;
    };
  };
};
