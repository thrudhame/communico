import { basename, dirname, join, resolve } from '@std/path';

export const defaultNativeLibrary = './.native/libturso_ffi.so';

export function isCompiledBinary(): boolean {
  // Deno mounts the standalone VFS at deno-compile-<executable name>.
  const mount = `deno-compile-${basename(Deno.execPath())}`;
  return import.meta.dirname!.split('/').includes(mount);
}

export function bundledPath(...parts: string[]): string {
  return resolve(import.meta.dirname!, '../..', ...parts);
}

function skipLocalProbe(error: unknown, compiled: boolean): boolean {
  return error instanceof Deno.errors.NotFound ||
    (compiled && error instanceof Deno.errors.PermissionDenied);
}

export function preferLocalPath(
  cwd: string,
  path: string,
  compiled = isCompiledBinary(),
): string {
  const local = join(cwd, path);
  try {
    Deno.lstatSync(local);
  } catch (error) {
    if (skipLocalProbe(error, compiled)) return bundledPath(path);
    // Let the consumer diagnose an unreadable local override.
  }
  return local;
}

export function resolveDefaultsPath(cwd: string): string {
  return preferLocalPath(cwd, 'defaults/communico.toml');
}

export function resolveAdminDistPath(cwd: string): string {
  // Source launches intentionally serve no UI if this instance has no build.
  const dist = 'web/dist';
  return isCompiledBinary()
    ? preferLocalPath(cwd, dist, true)
    : join(cwd, dist);
}

export function resolveMatrixRoutesPath(cwd: string): string {
  return preferLocalPath(cwd, 'api/endpoints/matrix');
}

async function nativeFileExists(
  path: string,
  compiled = isCompiledBinary(),
): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch (error) {
    if (skipLocalProbe(error, compiled)) return false;
    throw error;
  }
}

export async function resolveNativeLibrary(
  configuredPath: string,
  storeDir: string,
): Promise<string> {
  if (
    !isCompiledBinary() || configuredPath !== defaultNativeLibrary ||
    await nativeFileExists(configuredPath)
  ) return configuredPath;
  const adjacent = join(dirname(Deno.execPath()), 'libturso_ffi.so');
  if (await nativeFileExists(adjacent)) return adjacent;
  const bytes = await Deno.readFile(bundledPath(defaultNativeLibrary));
  return await extractNativeLibrary(bytes, storeDir);
}

async function makeNativeDirectory(path: string): Promise<Deno.FileInfo> {
  try {
    await Deno.mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  }
  return await Deno.lstat(path);
}

async function prepareNativeCacheParent(
  path: string,
  uid: number,
): Promise<void> {
  // Check from the root down so another user cannot replace a verified
  // directory through a writable ancestor. Sticky directories protect
  // entries owned by root or the runtime user, as in /tmp.
  const parent = dirname(path);
  if (parent !== path) await prepareNativeCacheParent(parent, uid);
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    info = await makeNativeDirectory(path);
  }
  if (
    !info.isDirectory || info.isSymlink ||
    (info.uid !== 0 && info.uid !== uid) || info.mode === null ||
    ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)
  ) {
    throw new Error(`Native library cache ancestor is not protected: ${path}`);
  }
}

export async function extractNativeLibrary(
  bytes: Uint8Array<ArrayBuffer>,
  storeDir: string,
): Promise<string> {
  const uid = Deno.uid();
  if (uid === null) throw new Error('Native library cache requires a Unix UID');
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const filename = `libturso_ffi-${
    new Uint8Array(hash).toHex().slice(0, 16)
  }.so`;
  // Keep the runtime cache outside store ownership, restore and backup trees.
  const parent = dirname(resolve(storeDir));
  await prepareNativeCacheParent(parent, uid);
  const cache = join(parent, '.communico-native');
  const info = await makeNativeDirectory(cache);
  if (
    !info.isDirectory || info.isSymlink || info.uid !== uid ||
    info.mode === null || (info.mode & 0o077) !== 0
  ) {
    throw new Error(
      `Native library cache must be a private directory owned by UID ${uid}: ${cache}`,
    );
  }
  const library = join(cache, filename);
  if (await matchesNativeLibrary(library, hash, bytes.length, uid)) {
    return library;
  }
  await publishNativeLibrary(cache, library, bytes);
  return library;
}

async function publishNativeLibrary(
  cache: string,
  library: string,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const temp = join(cache, `.libturso-${crypto.randomUUID()}.new`);
  const file = await Deno.open(temp, {
    createNew: true,
    write: true,
    mode: 0o700,
  });
  try {
    using output = file;
    let offset = 0;
    while (offset < bytes.length) {
      offset += await output.write(bytes.subarray(offset));
    }
    await output.sync();
    await Deno.rename(temp, library);
  } catch (error) {
    await Deno.remove(temp);
    throw error;
  }
}

async function matchesNativeLibrary(
  library: string,
  hash: ArrayBuffer,
  length: number,
  uid: number,
): Promise<boolean> {
  try {
    const stat = await Deno.lstat(library);
    if (
      !stat.isFile || stat.isSymlink || stat.uid !== uid ||
      stat.size !== length || stat.mode === null || (stat.mode & 0o077) !== 0
    ) return false;
    const actual = await crypto.subtle.digest(
      'SHA-256',
      await Deno.readFile(library),
    );
    return new Uint8Array(actual).toHex() === new Uint8Array(hash).toHex();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
