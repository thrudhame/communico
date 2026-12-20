import type { ConfigLeaf } from './config-meta.ts';
import { subscribeConfigReload } from './config-reload.ts';
import { config } from './config.ts';
import type { PoolOptions } from './store/pool.ts';

export type DynamicOption<T> = T | (() => T);

const STORE_LIVE_LEAVES = new Set<ConfigLeaf>([
  'store.checkpointlogbytes',
  'store.maxopenfiles',
  'store.idleseconds',
]);

export function applyStoreConfigReload(
  store: { reconfigure(next: Partial<PoolOptions>): void },
  result: Pick<import('./config-reload.ts').ConfigReload, 'ok' | 'changedLive'>,
): boolean {
  if (!result.ok) return false;
  if (!result.changedLive.some((leaf) => STORE_LIVE_LEAVES.has(leaf))) {
    return false;
  }
  const next = config().store;
  store.reconfigure({
    checkpointlogbytes: next.checkpointlogbytes,
    maxopenfiles: next.maxopenfiles,
    idleseconds: next.idleseconds,
  });
  return true;
}

export function subscribeStoreConfigReload(
  store: { reconfigure(next: Partial<PoolOptions>): void },
): () => void {
  return subscribeConfigReload(function onStoreConfigReload(result) {
    applyStoreConfigReload(store, result);
  });
}

export function resolveOption<T>(value: DynamicOption<T>): T {
  return typeof value === 'function' ? (value as () => T)() : value;
}

export function storageBudgetFor(bytes: number): number | null | undefined {
  return bytes === -1 ? undefined : bytes === 0 ? null : bytes;
}

export function livePageLimits(): { maxItems: number; maxBytes: number } {
  return {
    get maxItems() {
      return config().facade.batchmaxitems;
    },
    get maxBytes() {
      return config().facade.batchmaxbytes;
    },
  };
}

export type DynamicInterval = {
  rearm(): void;
  close(): void;
};

export function scheduleDynamicInterval(
  callback: () => void,
  intervalMs: DynamicOption<number>,
  options: {
    unref?: boolean;
    reloadOn?: readonly ConfigLeaf[];
  } = {},
): DynamicInterval {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cycleStartAt = Date.now();

  function schedule(delayOverride?: number) {
    if (stopped) return;
    if (timer !== undefined) clearTimeout(timer);
    if (delayOverride === undefined) cycleStartAt = Date.now();
    const delay = Math.max(
      1,
      Math.trunc(delayOverride ?? resolveOption(intervalMs)),
    );
    timer = setTimeout(function dynamicIntervalTick() {
      timer = undefined;
      if (stopped) return;
      callback();
      schedule();
    }, delay);
    if (options.unref) Deno.unrefTimer(Number(timer));
  }

  function rearm() {
    if (stopped) return;
    const elapsed = Math.max(0, Date.now() - cycleStartAt);
    const remaining = Math.max(
      1,
      Math.trunc(resolveOption(intervalMs)) - elapsed,
    );
    schedule(remaining);
  }

  const unsubscribe = options.reloadOn?.length
    ? subscribeConfigReload(function onIntervalConfigReload(result) {
      if (
        !result.ok ||
        !options.reloadOn!.some((leaf) => result.changedLive.includes(leaf))
      ) return;
      rearm();
    })
    : undefined;

  schedule();

  return {
    rearm,
    close() {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      unsubscribe?.();
    },
  };
}
