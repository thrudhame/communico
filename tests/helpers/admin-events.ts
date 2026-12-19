import { assert } from '@std/assert';
import WebSocket from 'ws';

export function eventClient(base: string, headers: Record<string, string>) {
  const socket = new WebSocket(base.replace(/^http/, 'ws') + '/api/v1/events', {
    headers,
  });
  const close = Promise.withResolvers<number>();
  const messages: unknown[] = [];
  let reader: PromiseWithResolvers<unknown> | undefined;
  socket.on('message', (raw) => {
    const event = JSON.parse(raw.toString());
    if (reader) {
      const deliver = reader;
      reader = undefined;
      deliver.resolve(event);
    } else messages.push(event);
  });
  socket.on('close', (code) => {
    reader?.reject(new Error(`Socket closed before its next frame: ${code}`));
    close.resolve(code);
  });
  socket.on('error', () => socket.terminate());
  return {
    closed: close.promise,
    async frame(): Promise<unknown> {
      if (messages.length) return messages.shift();
      assert(socket.readyState <= WebSocket.OPEN);
      const next = reader = Promise.withResolvers<unknown>();
      const timeout = setTimeout(
        () => next.reject(new Error('Missing event frame')),
        5000,
      );
      try {
        return await next.promise;
      } finally {
        clearTimeout(timeout);
        reader = undefined;
      }
    },
    async stop() {
      socket.terminate();
      await close.promise;
    },
  };
}
