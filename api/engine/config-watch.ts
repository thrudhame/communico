import { dirname, resolve } from '@std/path';
import { bootConfigInput } from './config.ts';
import { reloadConfig } from './config-reload.ts';

// When the conventional config directory does not exist yet, watch its nearest
// existing parent for creation, then transfer the watch to the new directory.
function watchLocation(target: string) {
  let match = target;
  let dir = dirname(match);
  for (;;) {
    try {
      const info = Deno.statSync(dir);
      if (info.isDirectory) {
        return {
          dir,
          match,
          dev: info.dev,
          ino: info.ino,
        };
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    match = dir;
    dir = dirname(dir);
  }
}

function sameWatchDirectory(
  a: ReturnType<typeof watchLocation>,
  b: ReturnType<typeof watchLocation>,
): boolean {
  if (a.dir !== b.dir || a.match !== b.match) return false;
  if (a.dev !== null && b.dev !== null && a.dev !== b.dev) return false;
  if (a.ino !== null && b.ino !== null && a.ino !== b.ino) return false;
  return true;
}

export function startConfigWatcher(): () => void {
  const { targetPath } = bootConfigInput();
  let location = watchLocation(targetPath);
  let watcher = Deno.watchFs(location.dir, { recursive: false });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const signals = Deno.build.os !== 'windows';
  if (signals) Deno.addSignalListener('SIGHUP', onSignal);
  void watch(watcher);
  // Close the startup gap between the first read and installing the watch.
  reloadConfig();
  return close;

  function onSignal() {
    clearTimeout(timer);
    reloadConfig();
  }

  function onDiskChange() {
    const next = watchLocation(targetPath);
    if (!sameWatchDirectory(next, location)) {
      const replacement = Deno.watchFs(next.dir, { recursive: false });
      watcher.close();
      watcher = replacement;
      location = next;
      void watch(watcher);
    }
    reloadConfig({ source: 'watch' });
  }

  async function watch(owner: Deno.FsWatcher) {
    for await (const event of owner) {
      if (closed || owner !== watcher) return;
      if (
        !event.paths.some(function isTarget(path) {
          const resolved = resolve(path);
          return resolved === location.match || resolved === location.dir;
        })
      ) continue;
      clearTimeout(timer);
      timer = setTimeout(onDiskChange, 150);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (signals) Deno.removeSignalListener('SIGHUP', onSignal);
    watcher.close();
  }
}
