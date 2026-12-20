import type { AdminApi } from './api.ts';
import { createLogTail, type LogTail } from './logs.ts';
import type { LogEntry } from '../protocol/types.ts';

type LogFilter = { level: string; source: string };
export type LogsState = Pick<LogTail, 'gap' | 'droppedBefore'> & {
  rows: readonly LogEntry[];
  filter: LogFilter;
  following: boolean;
  error?: string;
};

export function filterLogs(entries: readonly LogEntry[], filter: LogFilter) {
  return entries.filter(function matches(entry) {
    return (!filter.level || filter.level === entry.level) &&
      (!filter.source || filter.source === entry.source);
  });
}

const pageSize = 200;
const followIntervalMs = 3000;

export function createLogView(
  api: AdminApi,
  publish: (state: LogsState) => void,
  explain: (error: unknown) => string,
) {
  const tail = createLogTail(api);
  let filter: LogFilter = { level: '', source: '' };
  let active = false;
  let pending: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let following = false;
  let error: string | undefined;

  function update() {
    const { entries, gap, droppedBefore } = tail.state;
    publish({
      rows: filterLogs(entries, filter),
      filter,
      gap,
      droppedBefore,
      following,
      error,
    });
  }

  function setFilter(key: keyof LogFilter, value: string) {
    filter = { ...filter, [key]: value };
    update();
  }

  async function refresh() {
    if (!active) return;
    if (pending) {
      dirty = true;
      return;
    }
    clearTimeout(timer);
    const controller = new AbortController();
    pending = controller;
    const { signal } = controller;
    try {
      // Drain the ring in order. Yield after five pages even if writes keep arriving.
      for (let page = 0; page < 5; page++) {
        const after = tail.state.nextAfter;
        const next = await tail.poll(signal, pageSize);
        signal.throwIfAborted();
        following = true;
        error = undefined;
        update();
        if (!active || next.nextAfter - after < pageSize) break;
      }
    } catch (cause) {
      if (!signal.aborted) {
        following = false;
        error = explain(cause);
        update();
      }
    } finally {
      if (pending === controller) {
        pending = undefined;
        const delay = dirty ? 0 : followIntervalMs;
        dirty = false;
        if (active) timer = setTimeout(refresh, delay);
      }
    }
  }

  function onBoot(bootId: string) {
    if (tail.state.bootId === bootId) return;
    pending?.abort();
    pending = undefined;
    tail.setBootId(bootId);
    following = false;
    error = undefined;
    update();
  }

  function start() {
    active = true;
    void refresh();
  }

  function stop() {
    active = false;
    dirty = false;
    clearTimeout(timer);
  }

  function clear() {
    stop();
    pending?.abort();
    pending = undefined;
    tail.reset();
    filter = { level: '', source: '' };
    following = false;
    error = undefined;
    update();
  }

  return { start, stop, clear, refresh, onBoot, setFilter };
}
