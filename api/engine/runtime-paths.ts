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

function preferLocalPath(cwd: string, path: string): string {
  const local = join(cwd, path);
  try {
    Deno.lstatSync(local);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return bundledPath(path);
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
  return isCompiledBinary() ? preferLocalPath(cwd, dist) : join(cwd, dist);
}

export function resolveMatrixRoutesPath(cwd: string): string {
  return preferLocalPath(cwd, 'api/endpoints/matrix');
}

async function nativeFileExists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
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

export async function extractNativeLibrary(
  bytes: Uint8Array<ArrayBuffer>,
  storeDir: string,
): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const filename = `libturso_ffi-${
    new Uint8Array(hash).toHex().slice(0, 16)
  }.so`;
  // Keep the runtime cache outside store ownership, restore and backup trees.
  const cache = join(dirname(resolve(storeDir)), '.communico-native');
  await Deno.mkdir(cache, { recursive: true, mode: 0o700 });
  if (!(await Deno.lstat(cache)).isDirectory) {
    throw new Error(`Native library cache must be a directory: ${cache}`);
  }
  const library = join(cache, filename);
  if (await matchesNativeLibrary(library, hash, bytes.length)) return library;
  const temp = await Deno.makeTempFile({ dir: cache, prefix: '.libturso-' });
  try {
    await Deno.writeFile(temp, bytes);
    await Deno.chmod(temp, 0o755);
    await Deno.rename(temp, library);
  } catch (error) {
    await Deno.remove(temp);
    throw error;
  }
  return library;
}

async function matchesNativeLibrary(
  library: string,
  hash: ArrayBuffer,
  length: number,
): Promise<boolean> {
  try {
    const stat = await Deno.lstat(library);
    if (
      !stat.isFile || stat.size !== length || stat.mode === null ||
      (stat.mode & 0o777) !== 0o755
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
