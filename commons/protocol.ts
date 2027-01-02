import { canonicalJson } from '#engine/canonical-json.ts';
import type { RoomAdmissionScope } from '#engine/commons/admission.ts';
import {
  badRequest,
  CommonsError,
  unavailable,
} from '#engine/commons/errors.ts';
import {
  type PeerKeySnapshot,
  trustedKeyDocument,
} from '#engine/commons/keys.ts';
import { validatedKeyDocument } from '#engine/federation/key-document.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import type { Bindings, Config } from './runtime.ts';

export type Publication = {
  revision: number;
  home: PeerKeySnapshot;
  peers: readonly PeerKeySnapshot[];
  rooms: readonly RoomAdmissionScope[];
  routes: { server: string; host: string }[];
};
export const PRIVATE_PREFIX = '/_communico/commons/v1/';

export function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    badRequest('expected an object');
  }
  return raw as Record<string, unknown>;
}
export function text(raw: unknown): string {
  // Network readers own byte budgets. Do not impose a smaller identifier limit
  // here that could make a durably accepted job impossible to retrieve by ID.
  if (typeof raw !== 'string' || !raw) {
    badRequest('expected a nonempty string');
  }
  return raw;
}
export function integer(raw: unknown): number {
  if (!Number.isSafeInteger(raw) || Number(raw) < 0) {
    badRequest('expected a nonnegative safe integer');
  }
  return Number(raw);
}
export function host(raw: unknown): string {
  const value = text(raw);
  // DNS-only HTTPS authority. No ports, IP literals or URL components.
  if (
    !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/
      .test(value)
  ) badRequest('expected a DNS hostname on HTTPS port 443');
  return value;
}
export function configuration(env: Bindings): Config {
  const server = host(env.SERVER);
  const federationHost = host(env.FEDERATION_HOST);
  const privateHost = host(env.PRIVATE_HOST);
  if (privateHost === server || privateHost === federationHost) {
    badRequest('private and public hostnames must differ');
  }
  if (!/^[a-fA-F0-9]{64}$/.test(env.HOME_PIN)) {
    badRequest('expected an enrolled SHA256 certificate pin');
  }
  const limits = {
    transaction: integer(Number(env.MAX_TRANSACTION_BYTES)),
    private: integer(Number(env.MAX_PRIVATE_BYTES)),
    obligation: integer(Number(env.MAX_OBLIGATION_BYTES)),
    response: integer(Number(env.MAX_RESPONSE_BYTES)),
    stored: integer(Number(env.MAX_STORED_BYTES)),
  };
  if (
    Object.values(limits).some((n) => n < 1024) ||
    limits.transaction > 1024 * 1024 ||
    limits.obligation + 4096 > limits.private ||
    limits.private > 8 * 1024 * 1024 ||
    limits.response > 1024 * 1024
  ) badRequest('invalid deployment byte budgets');
  const config = {
    server,
    federationHost,
    privateHost,
    pin: env.HOME_PIN.toLowerCase(),
    generation: text(env.GENERATION),
    limits,
  };
  budgetJson({
    generation: config.generation,
    heads: [],
    activeHeads: Number.MAX_SAFE_INTEGER,
    headsTruncated: false,
    received: Number.MAX_SAFE_INTEGER,
    completed: Number.MAX_SAFE_INTEGER,
    issued: Number.MAX_SAFE_INTEGER,
    payloadBytes: config.limits.stored,
    budgets: config.limits,
    publication: { revision: Number.MAX_SAFE_INTEGER, digest: '0'.repeat(64) },
    alarm: Number.MAX_SAFE_INTEGER,
  }, limits.private);
  return config;
}
export async function boundedBytes(
  message: Request | Response,
  max: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const length = message.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > max)) {
    await message.body?.cancel();
    throw new CommonsError(413, 'M_TOO_LARGE', 'byte budget exceeded');
  }
  const reader = message.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > max) {
        throw new CommonsError(413, 'M_TOO_LARGE', 'byte budget exceeded');
      }
      parts.push(next.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
export function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    badRequest('invalid JSON');
  }
}
export function jsonResponse(value: unknown, max: number): Response {
  const body = budgetJson(value, max);
  return new Response(body, {
    headers: { 'content-type': 'application/json' },
  });
}
export function budgetJson(value: unknown, max: number): string {
  const body = JSON.stringify(value);
  if (new TextEncoder().encode(body).length > max) {
    unavailable('response exceeds deployment budget');
  }
  return body;
}
/** Request.url is the runtime-exposed original target. URL.search alone loses
 * a trailing bare question mark, which is still part of the signed URI. */
export function requestTarget(rawUrl: string): string {
  const start = rawUrl.indexOf('/', rawUrl.indexOf('://') + 3);
  return start < 0 ? '/' : rawUrl.slice(start);
}
export function failure(error: unknown): Response {
  if (error instanceof CommonsError) {
    return Response.json(
      { errcode: error.errcode, error: error.message },
      { status: error.status },
    );
  }
  // Never expose request bodies, signatures, SQL or platform exception text.
  return Response.json(
    { errcode: 'M_UNAVAILABLE', error: 'durable operation unavailable' },
    { status: 503 },
  );
}
function unique(entries: string[]): void {
  if (new Set(entries).size !== entries.length) {
    badRequest('duplicate identity');
  }
}
export async function validatePublication(
  raw: unknown,
  config: Config,
  now: number,
): Promise<Publication> {
  const value = record(raw);
  integer(value.revision);
  const home = record(value.home) as PeerKeySnapshot;
  if (home.server !== config.server) badRequest('wrong Home server');
  await trustedKeyDocument(home, now);
  await validatedKeyDocument(config.server, home.doc);
  budgetJson(home.doc, config.limits.response);
  if (
    !Array.isArray(value.peers) || !Array.isArray(value.rooms) ||
    !Array.isArray(value.routes)
  ) badRequest('invalid publication');
  const peers = value.peers as PeerKeySnapshot[];
  for (const peer of peers) {
    text(record(peer).server);
    await trustedKeyDocument(peer, now);
  }
  const rooms = value.rooms as RoomAdmissionScope[];
  for (const room of rooms) {
    const row = record(room);
    text(row.roomId);
    getRulebook(text(row.roomVersion));
    integer(row.revision);
    const from = integer(row.from);
    const until = integer(row.until);
    if (
      from > now || until < now || !Array.isArray(row.allowedOrigins) ||
      !row.allowedOrigins.every((origin) =>
        typeof origin === 'string' && origin
      )
    ) badRequest('invalid room scope');
    unique(row.allowedOrigins as string[]);
  }
  const routes = value.routes.map((raw) => {
    const route = record(raw);
    return { server: text(route.server), host: host(route.host) };
  });
  unique(peers.map((p) => p.server));
  unique(rooms.map((r) => r.roomId));
  unique(routes.map((r) => r.server));
  // Canonicalize to an immutable JSON representation before any storage await.
  return JSON.parse(canonicalJson({
    revision: value.revision,
    home,
    peers,
    rooms,
    routes,
  }));
}
