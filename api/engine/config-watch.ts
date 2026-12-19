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
      if (Deno.statSync(dir).isDirectory) return { dir, match };
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    match = dir;
    dir = dirname(dir);
  }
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
    if (next.dir !== location.dir) {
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
          return resolve(path) === location.match;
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
