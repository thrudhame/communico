// Admission reads composition's existing store identity; a request can never
// create or infer authority from its bookmark. Restore recovery stays separate.
import { readPublicationIdentity } from '#engine/facade/ownership.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Database } from '#engine/store/db.ts';
import {
  formatPosition,
  parsePosition,
  parseStreamToken,
  type StreamToken,
} from './tokens.ts';

async function publicationIdentity(server: Pick<Database, 'query'>) {
  const local = await readPublicationIdentity(server);
  if (local === null) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'publication domain unavailable',
    );
  }
  return local;
}

export async function bindPaginationToken(
  server: Pick<Database, 'query'>,
  payload: string,
): Promise<string> {
  return formatPosition((await publicationIdentity(server)).domain, payload);
}

/** Pagination never clamps a cut or requests sync's full-state reset. Legacy
 * payloads belong only to the original home; facades must issue their own. */
export async function localPaginationToken(
  server: Pick<Database, 'query'>,
  raw: string,
): Promise<string> {
  const local = await publicationIdentity(server);
  return paginationPayload(local.domain, local.node === 'home', raw);
}

export function paginationPayload(
  domain: string,
  legacy: boolean,
  raw: string,
): string {
  const position = parsePosition(raw);
  if (raw.startsWith('v1.') && position === null) {
    throw new MatrixError(
      400,
      'M_INVALID_PARAM',
      'invalid pagination position',
    );
  }
  if (
    position === null ? !legacy : position.domain !== domain
  ) {
    throw new MatrixError(
      400,
      'M_INVALID_PARAM',
      'foreign pagination position',
    );
  }
  return position?.payload ?? raw;
}

export async function requireStreamDomain(
  server: Pick<Database, 'query'>,
  token: StreamToken | null,
): Promise<string> {
  return (await classicStreamDomain(server, token)).domain;
}

/** Restore may render a gap for a foreign classic bookmark, but pagination
 * and other consumers continue to require their own publication domain. */
export async function classicStreamDomain(
  server: Pick<Database, 'query'>,
  token: StreamToken | null,
  allowGap?: () => Promise<boolean>,
) {
  const local = await publicationIdentity(server);
  // The original home store alone retains its pre-domain grammar. An enrolled
  // facade cannot reinterpret a home legacy token as a locally issued position.
  const foreign = token !== null &&
    (token.domain === undefined
      ? local.node !== 'home'
      : token.domain !== local.domain);
  if (foreign && !(await allowGap?.())) {
    throw new MatrixError(
      400,
      'M_UNKNOWN_POS',
      'foreign sync position; retry without since for a full resync',
    );
  }
  return { domain: local.domain, foreign };
}

/** Sliding positions retain exact issued spelling and connection ownership.
 * Check this boundary before completion admission or any lease mutation. */
export async function requireSlidingDomain(
  server: Pick<Database, 'query'>,
  raw: string | null,
): Promise<string> {
  const local = await publicationIdentity(server);
  return slidingDomain(local.domain, local.node === 'home', raw);
}

export function slidingDomain(
  domain: string,
  legacy: boolean,
  raw: string | null,
) {
  if (raw !== null) {
    const position = parsePosition(raw);
    if (
      position === null
        ? raw.startsWith('v1.') || !legacy
        : position.domain !== domain
    ) {
      throw new MatrixError(
        400,
        'M_UNKNOWN_POS',
        'unknown sliding sync position',
      );
    }
  }
  return domain;
}

/** An extension receipt is not the room connection position. A client can
 * retain it after expiring pos. PR 6 can independently resolve portable proof
 * here; until then only the exact local spelling is eligible for inbox lookup. */
export async function localSlidingReceipt(
  server: Pick<Database, 'query'>,
  pos: string | null,
  raw: string | null,
): Promise<string | null> {
  // A new local connection has no receipt from a predecessor. Never resolve
  // one using its new connection ID; a portable resolver must be separate.
  if (pos === null || raw === null) return null;
  await requireSlidingDomain(server, raw);
  return raw;
}

export async function parseLocalStreamToken(
  server: Pick<Database, 'query'>,
  raw: string | null,
): Promise<StreamToken | null> {
  const token = parseStreamToken(raw);
  if (token !== null) await requireStreamDomain(server, token);
  return token;
}
