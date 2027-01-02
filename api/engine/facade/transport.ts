// Dedicated link TLS, not Matrix TLS or bearer authentication. The client pin
// check runs inside TLS verification, before HTTPS can send application bytes.
import { timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { createServer, request as httpsRequest } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type Duplex, Readable } from 'node:stream';
import { checkServerIdentity, type TLSSocket } from 'node:tls';
// @deno-types="npm:@types/ws@8.18.2"
import WebSocket, { WebSocketServer } from 'ws';
import { config } from '#engine/config.ts';
import { certificatePin, readProtectedFile } from './identity.ts';
import { LinkError } from './protocol.ts';
import { PEER_PREFIX } from './peer-protocol.ts';
import { lines } from './notices.ts';
import { requestFailure } from '#engine/request-diagnostics.ts';
import { isStoragePressure } from '#engine/store/pressure.ts';
import { TLS_BODY_BYTES, TLS_EXCHANGE, tlsError } from '#engine/tls/wire.ts';

function failureStatus(error: unknown): number {
  return error instanceof LinkError
    ? error.status
    : isStoragePressure(error)
    ? 503
    : 500;
}

export type LinkTls = { cert: string; key: string; ca: string[] };
export const LINK_PREFIX = '/_communico/link/v1/';

export function linkDeadlineMs() {
  return config().federation.timeoutms;
}

export async function loadLinkTls(files: {
  linkcert: string;
  linkkey: string;
  linkcacerts: string[];
}): Promise<LinkTls> {
  return {
    cert: await Deno.readTextFile(files.linkcert),
    key: await readProtectedFile(files.linkkey),
    ca: await Promise.all(
      files.linkcacerts.map((path) => Deno.readTextFile(path)),
    ),
  };
}

function samePin(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function headersOf(message: IncomingMessage): Headers {
  const headers = new Headers();
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    headers.append(message.rawHeaders[i], message.rawHeaders[i + 1]);
  }
  return headers;
}

export async function writeResponse(
  target: ServerResponse,
  response: Response,
  signal: AbortSignal,
): Promise<void> {
  target.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) {
    const reader = response.body.getReader();
    const abort = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) abort();
      for (;;) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        if (!target.write(value)) await once(target, 'drain', { signal });
      }
    } finally {
      signal.removeEventListener('abort', abort);
      reader.releaseLock();
    }
  }
  target.end();
}

export async function startLinkTransport(options: {
  hostname: string;
  port: number;
  tls: LinkTls;
  authorize(pin: string, address: string | undefined): Promise<boolean>;
  peers?: {
    readonly maxBytes: number;
    signal(pin: string): AbortSignal | undefined;
    authorize(pin: string): Promise<boolean>;
    handle(request: Request, pin: string): Promise<Response>;
  };
  handle(request: Request, peerPin: string): Promise<Response>;
}): Promise<{ url: string; close(): Promise<void> }> {
  const sockets = new Set<Duplex>();
  const active = new Set<Promise<void>>();
  const aborts = new Set<AbortController>();
  const upgrades = new WebSocketServer({ noServer: true, maxPayload: 0 });
  let closing = false;
  const server = createServer({
    ...options.tls,
    requestCert: true,
    rejectUnauthorized: true,
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  // Failed TLS handshakes are not application errors or logged credentials.
  server.on('tlsClientError', () => {});
  server.on('upgrade', (incoming, socket, head) => {
    socket.on('error', () => {});
    const controller = new AbortController();
    aborts.add(controller);
    const abort = () => controller.abort();
    socket.once('close', abort);
    const work = (async () => {
      let response: Response | undefined;
      let ws: WebSocket | undefined;
      let diagnosed = false;
      const report = (error: unknown) => {
        if (diagnosed) return;
        diagnosed = true;
        requestFailure(incoming, error);
      };
      const interrupt = () => ws ? ws.terminate() : socket.destroy();
      controller.signal.addEventListener('abort', interrupt, { once: true });
      try {
        const tls = incoming.socket as TLSSocket;
        const raw = tls.getPeerCertificate()?.raw;
        const pin = raw && tls.authorized ? certificatePin(raw) : '';
        if (
          closing || !pin || !await options.authorize(pin, tls.remoteAddress)
        ) {
          throw new LinkError(
            'LINK_IDENTITY_MISMATCH',
            'home TLS pin mismatch',
            403,
          );
        }
        const url = new URL(incoming.url ?? '/', 'https://link.invalid');
        if (
          incoming.method !== 'GET' || url.pathname !== LINK_PREFIX + 'notices'
        ) {
          throw new LinkError('LINK_BAD_RECORD', 'not a notice endpoint', 404);
        }
        controller.signal.throwIfAborted();
        response = await options.handle(
          new Request(url, {
            headers: headersOf(incoming),
            signal: controller.signal,
          }),
          pin,
        );
        if (!response.ok) {
          socket.end(
            `HTTP/1.1 ${response.status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
          );
          return;
        }
        if (
          !response.body ||
          response.headers.get('content-type') !== 'application/x-ndjson'
        ) {
          throw new LinkError('LINK_BAD_RECORD', 'not a notice stream', 400);
        }
        controller.signal.throwIfAborted();
        // Domain authentication is complete before the library sends HTTP 101
        // or processes any buffered application frames in head.
        upgrades.handleUpgrade(incoming, socket, head, (upgraded) => {
          ws = upgraded;
          ws.on('error', (error) => {
            report(error);
            abort();
          });
          ws.on('close', abort);
          // The home never sends application messages on this channel.
          ws.on('message', () => ws!.terminate());
        });
        if (!ws) return;
        for await (const line of lines(response.body)) {
          if (controller.signal.aborted) break;
          await new Promise<void>((resolve, reject) => {
            ws!.send(
              line,
              { binary: false },
              (error) => error ? reject(error) : resolve(),
            );
          });
        }
      } catch (error) {
        if (!(error instanceof LinkError) || error.status >= 500) {
          report(error);
        }
        if (!ws && !socket.destroyed) {
          const status = failureStatus(error);
          socket.end(
            `HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
          );
        }
      } finally {
        await response?.body?.cancel().catch(() => {});
        ws?.terminate();
        controller.abort();
        socket.removeListener('close', abort);
        controller.signal.removeEventListener('abort', interrupt);
        aborts.delete(controller);
      }
    })();
    active.add(work);
    void work.finally(() => active.delete(work));
  });
  server.on('request', (incoming, outgoing) => {
    const controller = new AbortController();
    aborts.add(controller);
    const abort = () => controller.abort();
    const interrupt = () => {
      if (!incoming.complete) incoming.destroy();
    };
    controller.signal.addEventListener('abort', interrupt, { once: true });
    outgoing.once('close', abort);
    let managedTls = false;
    let peerSignal: AbortSignal | undefined;
    const retired = () => {
      controller.abort();
      outgoing.destroy();
    };
    const work = (async () => {
      try {
        const socket = incoming.socket as TLSSocket;
        const raw = socket.getPeerCertificate()?.raw;
        const pin = raw && socket.authorized ? certificatePin(raw) : '';
        const target = new URL(incoming.url ?? '/', 'https://link.invalid');
        const peer = target.pathname.startsWith(PEER_PREFIX);
        // Fresh admission per request, before reading the body. Do not cache a
        // pending/enrolled/revoked authority decision on a keep-alive socket.
        if (
          closing || !pin ||
          !(peer
            ? await options.peers?.authorize(pin)
            : await options.authorize(pin, socket.remoteAddress))
        ) {
          outgoing.writeHead(403, { connection: 'close' });
          outgoing.end('{"code":"LINK_IDENTITY_MISMATCH"}');
          return;
        }
        if (!peer && !target.pathname.startsWith(LINK_PREFIX)) {
          outgoing.writeHead(404, { connection: 'close' }).end();
          return;
        }
        if (peer) {
          peerSignal = options.peers!.signal(pin);
          if (!peerSignal || peerSignal.aborted) {
            throw new LinkError('LINK_IDENTITY_MISMATCH', 'retired peer', 403);
          }
          peerSignal.addEventListener('abort', retired, { once: true });
        }
        managedTls = target.pathname === LINK_PREFIX + TLS_EXCHANGE;
        if (managedTls && (incoming.method !== 'POST' || target.search)) {
          outgoing.writeHead(404, { connection: 'close' }).end();
          return;
        }
        if (
          managedTls &&
          Number(incoming.headers['content-length']) > TLS_BODY_BYTES
        ) throw tlsError('size');
        controller.signal.throwIfAborted();
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (
          const chunk of managedTls
            ? incoming.iterator({ destroyOnReturn: false })
            : incoming
        ) {
          size += chunk.length;
          if (peer && size > options.peers!.maxBytes) {
            throw new LinkError(
              'LINK_BAD_RECORD',
              'peer page exceeds budget',
              413,
            );
          }
          if (managedTls && size > TLS_BODY_BYTES) throw tlsError('size');
          chunks.push(chunk);
        }
        controller.signal.throwIfAborted();
        if (managedTls && !incoming.complete) throw tlsError('bad');
        const method = incoming.method ?? 'GET';
        const request = new Request(target, {
          method,
          headers: headersOf(incoming),
          signal: controller.signal,
          body: method === 'GET' || method === 'HEAD'
            ? undefined
            : Buffer.concat(chunks),
        });
        await writeResponse(
          outgoing,
          await (peer ? options.peers! : options).handle(request, pin),
          controller.signal,
        );
      } catch (error) {
        if (!(error instanceof LinkError) || error.status >= 500) {
          requestFailure(
            incoming,
            managedTls
              ? tlsError(isStoragePressure(error) ? 'storage' : 'bad')
              : error,
          );
        }
        if (outgoing.headersSent) outgoing.destroy();
        else {
          outgoing.writeHead(failureStatus(error), {
            'content-type': 'application/json',
            connection: 'close',
          }).end(
            JSON.stringify({
              code: error instanceof LinkError
                ? error.code
                : isStoragePressure(error)
                ? 'LINK_UNAVAILABLE'
                : 'LINK_INTERNAL_ERROR',
            }),
          );
        }
      } finally {
        peerSignal?.removeEventListener('abort', retired);
        outgoing.removeListener('close', abort);
        controller.signal.removeEventListener('abort', interrupt);
        aborts.delete(controller);
      }
    })();
    active.add(work);
    void work.finally(() => active.delete(work));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.hostname, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('link listener not bound');
  }
  const host = options.hostname.includes(':')
    ? `[${options.hostname}]`
    : options.hostname;
  let closed: Promise<void> | undefined;
  return {
    url: `https://${host}:${address.port}`,
    close() {
      return closed ??= (async () => {
        closing = true;
        const stopped = new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
        server.closeIdleConnections();
        for (const controller of aborts) controller.abort();
        // Domain handlers finish before callers may close their owned store.
        await Promise.all(active);
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => upgrades.close(() => resolve()));
        await stopped;
      })();
    },
  };
}

export class LinkClient {
  private readonly origin: URL;
  constructor(
    private readonly tls: LinkTls,
    private readonly peer: { url: string; pin: string },
  ) {
    this.origin = new URL(peer.url);
    if (
      this.origin.protocol !== 'https:' || this.origin.username ||
      this.origin.password ||
      this.origin.pathname !== '/' || this.origin.search || this.origin.hash ||
      !/^[a-f0-9]{64}$/.test(peer.pin)
    ) {
      throw new LinkError('LINK_IDENTITY_MISMATCH', 'invalid link peer', 403);
    }
  }

  private target(path: string): URL {
    const url = new URL(path, this.origin);
    const prefix = path.startsWith(PEER_PREFIX) ? PEER_PREFIX : LINK_PREFIX;
    if (
      !path.startsWith(prefix) || url.origin !== this.origin.origin ||
      !url.pathname.startsWith(prefix) || url.hash
    ) {
      throw new LinkError('LINK_BAD_RECORD', 'invalid link path', 400);
    }
    return url;
  }

  private tlsOptions() {
    return {
      ...this.tls,
      agent: false as const,
      rejectUnauthorized: true,
      checkServerIdentity: (
        hostname: string,
        cert: import('node:tls').PeerCertificate,
      ) => {
        const error = checkServerIdentity(hostname, cert);
        if (error) return error;
        if (!cert.raw || !samePin(certificatePin(cert.raw), this.peer.pin)) {
          return new LinkError(
            'LINK_IDENTITY_MISMATCH',
            'facade TLS pin mismatch',
            403,
          );
        }
      },
    };
  }

  async websocket(
    path: string,
    init: { headers: HeadersInit; signal: AbortSignal },
  ): Promise<ReadableStream<string>> {
    const url = this.target(path);
    if (url.pathname !== LINK_PREFIX + 'notices') {
      throw new LinkError('LINK_BAD_RECORD', 'not a notice endpoint', 400);
    }
    init.signal.throwIfAborted();
    return await new Promise<ReadableStream<string>>((resolve, reject) => {
      const ws = new WebSocket(url, {
        ...this.tlsOptions(),
        headers: Object.fromEntries(new Headers(init.headers)),
        handshakeTimeout: config().federation.timeoutms,
        perMessageDeflate: false,
        maxPayload: 0,
      });
      let ended = false;
      let opened = false;
      let controller: ReadableStreamDefaultController<string>;
      const body = new ReadableStream<string>({
        start(value) {
          controller = value;
        },
        pull() {
          ws.resume();
        },
        cancel() {
          ended = true;
          ws.terminate();
        },
      });
      const stop = () => {
        if (!ended) {
          ended = true;
          controller.error(init.signal.reason);
        }
        reject(init.signal.reason);
        ws.terminate();
      };
      init.signal.addEventListener('abort', stop, { once: true });
      ws.on('open', () => {
        opened = true;
        resolve(body);
      });
      ws.on('message', (data, binary) => {
        if (ended) return;
        if (binary) {
          ended = true;
          controller.error(
            new LinkError('LINK_BAD_RECORD', 'binary notice', 400),
          );
          ws.terminate();
        } else {
          controller.enqueue(data.toString());
          if ((controller.desiredSize ?? 0) <= 0) ws.pause();
        }
      });
      ws.on('error', (error) => {
        if (!ended) {
          ended = true;
          controller.error(error);
        }
        reject(error);
      });
      ws.on('close', () => {
        init.signal.removeEventListener('abort', stop);
        if (!ended) {
          ended = true;
          controller.close();
        }
        if (!opened) {
          reject(
            new LinkError('LINK_UNAVAILABLE', 'notice connection closed', 503),
          );
        }
      });
      if (init.signal.aborted) stop();
    });
  }

  async fetch(path: string, init?: RequestInit): Promise<Response> {
    const url = this.target(path);
    const input = new Request(url, init);
    input.signal.throwIfAborted();
    const body = input.body
      ? Buffer.from(await input.arrayBuffer())
      : undefined;
    input.signal.throwIfAborted();
    return await new Promise<Response>((resolve, reject) => {
      // Reuse the operator's outbound federation deadline for finite link
      // exchanges. Clearing an admitted notice deadline never clears shutdown.
      const deadline = new AbortController();
      const signal = AbortSignal.any([input.signal, deadline.signal]);
      const timer = setTimeout(() =>
        deadline.abort(
          new LinkError(
            'LINK_UNAVAILABLE',
            'link exchange deadline exceeded',
            503,
          ),
        ), linkDeadlineMs());
      let response: IncomingMessage | undefined;
      const stop = () => {
        const error = signal.reason instanceof Error
          ? signal.reason
          : new Error('link exchange aborted');
        req.destroy(error);
        response?.destroy(error);
      };
      const finished = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      };
      const req = httpsRequest(url, {
        ...this.tlsOptions(),
        method: input.method,
        headers: Object.fromEntries(input.headers),
        signal,
      }, (res) => {
        response = res;
        res.once('close', finished);
        const status = res.statusCode ?? 500;
        if (
          input.method === 'GET' && url.pathname === LINK_PREFIX + 'notices' &&
          input.headers.get('accept') === 'text/event-stream' &&
          status === 200 &&
          headersOf(res).get('content-type')?.split(';')[0].trim() ===
            'text/event-stream'
        ) {
          clearTimeout(timer);
        }
        const empty = input.method === 'HEAD' || status === 204 ||
          status === 205 || status === 304;
        if (empty) res.resume();
        resolve(
          new Response(
            empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>,
            {
              status,
              headers: headersOf(res),
            },
          ),
        );
      });
      signal.addEventListener('abort', stop, { once: true });
      req.once('error', (error) => {
        if (!response) finished();
        reject(error);
      });
      if (signal.aborted) stop();
      req.end(body);
    });
  }
}
