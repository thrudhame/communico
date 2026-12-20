import { adminEventsPath } from '../client/api.ts';
import type { OpenEventSocket } from '../client/events.ts';
import { adminUrl } from './http.ts';

export function adminSocketUrl(page: string): URL {
  const url = adminUrl(adminEventsPath, page);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}

export function createBrowserEventSocket(
  page = () => location.href,
  connect = (url: URL) => new WebSocket(url),
): OpenEventSocket {
  return function openAdminSocket(handlers) {
    const socket = connect(adminSocketUrl(page()));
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
}

export const openAdminSocket = createBrowserEventSocket();

export function watchBrowserOnline(onChange: (online: boolean) => void) {
  function report() {
    // The browser exposes this flag; the server-side Navigator type does not.
    const network = navigator as Navigator & { readonly onLine?: boolean };
    onChange(network.onLine !== false);
  }
  globalThis.addEventListener('online', report);
  globalThis.addEventListener('offline', report);
  report();
  return function unwatch() {
    globalThis.removeEventListener('online', report);
    globalThis.removeEventListener('offline', report);
  };
}
