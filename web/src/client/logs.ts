import type { LogEntry, LogPage } from '../protocol/types.ts';
import type { AdminApi } from './api.ts';

export type LogTail = Readonly<{
  bootId: string | null;
  entries: readonly LogEntry[];
  nextAfter: number;
  droppedBefore: number | null;
  gap: boolean;
}>;

export function createLogTail(api: AdminApi) {
  let state: LogTail = empty(null);
  let generation = 0;
  let pending: Promise<LogTail> | undefined;

  function empty(bootId: string | null): LogTail {
    return {
      bootId,
      entries: [],
      nextAfter: 0,
      droppedBefore: null,
      gap: false,
    };
  }

  function reset(bootId: string | null = null) {
    generation++;
    pending = undefined;
    state = empty(bootId);
  }

  function setBootId(bootId: string) {
    if (state.bootId !== bootId) reset(bootId);
  }

  function append(page: LogPage, previous: LogTail): LogTail {
    return {
      bootId: previous.bootId,
      entries: [...previous.entries, ...page.entries].slice(-1000),
      nextAfter: page.nextAfter,
      droppedBefore: page.droppedBefore,
      gap: previous.gap ||
        (page.droppedBefore !== null &&
          previous.nextAfter + 1 < page.droppedBefore),
    };
  }

  function poll(signal?: AbortSignal, limit?: number): Promise<LogTail> {
    signal?.throwIfAborted();
    if (pending) return pending;
    const current = generation;
    const before = state;
    pending = api.request('GET /logs', {
      query: { after: before.nextAfter, limit },
      signal,
    }).then(function update(page) {
      signal?.throwIfAborted();
      if (generation === current) state = append(page, before);
      return state;
    }).finally(function finish() {
      if (generation === current) pending = undefined;
    });
    return pending;
  }

  return {
    get state() {
      return state;
    },
    poll,
    setBootId,
    reset,
  };
}
