import type {
  AdminEvent,
  AdminEventBus,
  AdminEventTopic,
} from '#engine/admin/events.ts';
import type { AdminAuthentication } from '#engine/admin/sessions.ts';
import { requestFailure } from '#engine/request-diagnostics.ts';
import { AdminHttpError } from './errors.ts';

const HEARTBEAT_MS = 25_000;
const COALESCE_MS = 150;

export function upgradeAdminEvents(
  request: Request,
  events: AdminEventBus,
  auth: AdminAuthentication,
  isCurrent: () => Promise<boolean>,
): Response {
  if (events.closed || request.signal.aborted) {
    throw new AdminHttpError(503, 'unavailable', 'Server draining');
  }
  let upgrade: ReturnType<typeof Deno.upgradeWebSocket>;
  try {
    upgrade = Deno.upgradeWebSocket(request);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new AdminHttpError(
      400,
      'invalid_upgrade',
      'Invalid WebSocket upgrade',
    );
  }
  const { socket, response } = upgrade;
  const ended = Promise.withResolvers<void>();
  const pending = new Set<AdminEventTopic>();
  let flush: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let checking: Promise<void> | undefined;
  let closeCode: number | undefined;
  let ready = false;
  const unsubscribe = events.subscribe(onEvent);

  socket.addEventListener('open', onOpen);
  socket.addEventListener('close', onEnd);
  socket.addEventListener('error', onEnd);

  function onOpen(): void {
    if (closeCode !== undefined) {
      socket.close(closeCode);
      return;
    }
    check(function hello() {
      socket.send(JSON.stringify({
        type: 'hello',
        bootId: events.bootId,
        heartbeatMs: HEARTBEAT_MS,
      }));
      ready = true;
      heartbeat = setInterval(ping, HEARTBEAT_MS);
    });
  }

  function ping(): void {
    check(function sendPing() {
      if (socket.bufferedAmount === 0) socket.send('{"type":"ping"}');
    });
  }

  function check(send: () => void): void {
    if (checking || closeCode !== undefined) return;
    checking = isCurrent().then(function sendIfCurrent(current) {
      if (!current) close(4401);
      else if (
        closeCode === undefined && socket.readyState === WebSocket.OPEN
      ) send();
    }).catch(function failed(error) {
      requestFailure(request, error);
      close(1011);
    }).finally(function checkSettled() {
      checking = undefined;
      scheduleFlush();
    });
  }

  function scheduleFlush(): void {
    if (
      !ready || closeCode !== undefined || checking || flush !== undefined ||
      !pending.size
    ) {
      return;
    }
    flush = setTimeout(flushChanges, COALESCE_MS);
  }

  function flushChanges(): void {
    flush = undefined;
    if (socket.bufferedAmount > 0) {
      scheduleFlush();
      return;
    }
    check(function sendChanges() {
      socket.send(JSON.stringify({ type: 'changed', topics: [...pending] }));
      pending.clear();
    });
  }

  function close(code: number): void {
    if (closeCode !== undefined) return;
    closeCode = code;
    clearInterval(heartbeat);
    clearTimeout(flush);
    pending.clear();
    if (socket.readyState === WebSocket.OPEN) socket.close(code);
  }

  function onEnd(): void {
    close(1000);
    // Keep ownership of any in-flight check until it releases its DB work.
    void Promise.resolve(checking).finally(function release() {
      unsubscribe();
      ended.resolve();
    });
  }

  function onEvent(event: AdminEvent): void | Promise<void> {
    switch (event.type) {
      case 'changed':
        if (closeCode !== undefined) return;
        pending.add(event.topic);
        scheduleFlush();
        return;
      case 'revokeSession':
        if (event.sessionId === auth.session.id) close(4401);
        return;
      case 'revokeUser':
        if (event.userId === auth.user.userId) close(4401);
        return;
      case 'shutdown':
        close(1001);
        return ended.promise;
    }
  }

  return response;
}
