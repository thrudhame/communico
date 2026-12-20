import { adminEventsPath } from '../client/api.ts';
import type { OpenEventSocket } from '../client/events.ts';
import { adminUrl } from './http.ts';

export const openAdminSocket: OpenEventSocket = function openAdminSocket(
  handlers,
) {
  const url = adminUrl(adminEventsPath, location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  function message(event: MessageEvent) {
    handlers.message(event.data);
  }
  function close(event: CloseEvent) {
    handlers.close(event.code);
  }
  socket.addEventListener('message', message);
  socket.addEventListener('close', close);
  return function disconnect() {
    socket.removeEventListener('message', message);
    socket.removeEventListener('close', close);
    socket.close();
  };
};
