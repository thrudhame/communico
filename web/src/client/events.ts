import { isRecord } from '../protocol/errors.ts';
import {
  type AdminEventFrame,
  type EventTopic,
  eventTopics,
} from '../protocol/types.ts';

type SocketHandlers = {
  message(data: unknown): void;
  close(code: number): void;
};
export type OpenEventSocket = (handlers: SocketHandlers) => () => void;
type Schedule = (callback: () => void, delayMs: number) => () => void;
type EventState =
  | { status: 'stopped' | 'connecting' | 'reconnecting' }
  | { status: 'live'; bootId: string; heartbeatMs: number };
type EventOptions = {
  open: OpenEventSocket;
  onChanged(topics: readonly EventTopic[]): void;
  onHeartbeat?(): void;
  onBoot(bootId: string): void;
  onReconnect(): void;
  onSessionEnded(): void;
  checkSession?(): Promise<boolean>;
  onState?(state: EventState): void;
  schedule?: Schedule;
};

const knownTopics = new Set<string>(eventTopics);
const changedWindowMs = 150;

export function decodeEventFrame(data: unknown): AdminEventFrame | null {
  if (typeof data !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  switch (value.type) {
    case 'hello':
      return typeof value.bootId === 'string' && value.bootId.length > 0 &&
          typeof value.heartbeatMs === 'number' &&
          Number.isSafeInteger(value.heartbeatMs) && value.heartbeatMs > 0 &&
          value.heartbeatMs <= 2_147_483_647 / 2
        ? {
          type: 'hello',
          bootId: value.bootId,
          heartbeatMs: value.heartbeatMs,
        }
        : null;
    case 'ping':
      return { type: 'ping' };
    case 'changed':
      if (!Array.isArray(value.topics)) return null;
      return {
        type: 'changed',
        topics: value.topics.filter(function known(topic): topic is EventTopic {
          return typeof topic === 'string' && knownTopics.has(topic);
        }),
      };
    default:
      return null;
  }
}

function scheduleTimeout(callback: () => void, delayMs: number) {
  const timer = setTimeout(callback, delayMs);
  return function cancel() {
    clearTimeout(timer);
  };
}

export function createEventStream(options: EventOptions) {
  const schedule = options.schedule ?? scheduleTimeout;
  const pending = new Set<EventTopic>();
  let state: EventState = { status: 'stopped' };
  let generation = 0;
  let delay = 1000;
  let lastBootId: string | undefined;
  let closeSocket: (() => void) | undefined;
  let cancelReconnect: (() => void) | undefined;
  let cancelWatchdog: (() => void) | undefined;
  let cancelDispatch: (() => void) | undefined;

  function publish(next: EventState) {
    state = next;
    options.onState?.(state);
  }

  function disconnect() {
    generation++;
    cancelWatchdog?.();
    cancelDispatch?.();
    pending.clear();
    cancelWatchdog = cancelDispatch = undefined;
    const close = closeSocket;
    closeSocket = undefined;
    close?.();
  }

  function stop() {
    disconnect();
    cancelReconnect?.();
    cancelReconnect = undefined;
    lastBootId = undefined;
    delay = 1000;
    publish({ status: 'stopped' });
  }

  function reconnect() {
    disconnect();
    const current = generation;
    publish({ status: 'reconnecting' });
    if (generation !== current) return;
    cancelReconnect = schedule(connect, delay);
    delay = Math.min(delay * 2, 15_000);
  }

  function watch(waitMs: number) {
    cancelWatchdog?.();
    cancelWatchdog = schedule(reconnect, waitMs);
  }

  function dispatch() {
    cancelDispatch = undefined;
    const topics = [...pending];
    pending.clear();
    options.onChanged(topics);
  }

  function connect() {
    cancelReconnect = undefined;
    const current = ++generation;
    const handlers: SocketHandlers = {
      message(data) {
        if (generation !== current) return;
        const frame = decodeEventFrame(data);
        if (!frame) return;
        if (frame.type === 'hello') {
          if (state.status === 'live') return;
          const reconnected = lastBootId !== undefined;
          if (lastBootId !== frame.bootId) options.onBoot(frame.bootId);
          if (generation !== current) return;
          lastBootId = frame.bootId;
          delay = 1000;
          publish({
            status: 'live',
            bootId: frame.bootId,
            heartbeatMs: frame.heartbeatMs,
          });
          if (generation !== current) return;
          watch(frame.heartbeatMs * 2);
          if (reconnected) options.onReconnect();
          return;
        }
        if (state.status !== 'live') return;
        watch(state.heartbeatMs * 2);
        if (frame.type === 'ping') options.onHeartbeat?.();
        if (frame.type !== 'changed') return;
        for (const topic of frame.topics) pending.add(topic);
        if (pending.size) {
          cancelDispatch ??= schedule(dispatch, changedWindowMs);
        }
      },
      close(code) {
        if (generation !== current) return;
        if (code === 4401) {
          stop();
          options.onSessionEnded();
          return;
        }
        const handshakeFailed = state.status !== 'live';
        if (handshakeFailed && options.checkSession) {
          disconnect();
          const afterDisconnect = generation;
          void options.checkSession().then((authenticated) => {
            if (generation !== afterDisconnect) return;
            if (!authenticated) {
              stop();
              options.onSessionEnded();
            } else {
              reconnect();
            }
          }, () => {
            if (generation === afterDisconnect) reconnect();
          });
          return;
        }
        reconnect();
      },
    };
    try {
      const close = options.open(handlers);
      if (generation !== current) close();
      else {
        closeSocket = close;
        if (state.status !== 'live') watch(50_000);
      }
    } catch {
      reconnect();
    }
  }

  function start() {
    if (state.status !== 'stopped') return;
    const current = generation;
    publish({ status: 'connecting' });
    if (generation === current) connect();
  }

  return {
    get state() {
      return state;
    },
    start,
    stop,
  };
}
