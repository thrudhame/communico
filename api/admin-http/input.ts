import { config } from '#engine/config.ts';
import { AdminHttpError } from './errors.ts';

type Body = Record<string, unknown>;

export async function readAdminBody(
  request: Request,
  allowed: readonly string[],
  maxBytes = config().server.maxrequestbytes,
): Promise<Body> {
  let remaining = maxBytes;
  const length = request.headers.get('Content-Length');
  if (length && /^\d+$/.test(length) && Number(length) > remaining) {
    throw payloadTooLarge();
  }
  if (!request.body) return {};
  const bytes = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (chunk.byteLength > remaining) throw payloadTooLarge();
        remaining -= chunk.byteLength;
        controller.enqueue(chunk);
      },
    }),
  );
  const text = await new Response(bytes).text();
  // Deno.serve can give a bodyless DELETE an empty stream even when
  // Content-Length is absent.
  if (text === '') return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new AdminHttpError(400, 'invalid_json', 'Malformed JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AdminHttpError(400, 'invalid_body', 'Expected a JSON object');
  }
  if (Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new AdminHttpError(400, 'invalid_body', 'Unknown field in JSON body');
  }
  return body as Body;
}

function payloadTooLarge(): AdminHttpError {
  return new AdminHttpError(413, 'payload_too_large', 'Payload too large');
}

export function decodePathPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new AdminHttpError(400, 'invalid_path', 'Malformed path parameter');
  }
}

export function adminQueryInteger(
  params: URLSearchParams,
  field: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = params.get(field);
  if (raw === null) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new AdminHttpError(
      400,
      'invalid_query',
      `${field} must be an integer from ${min} to ${max}`,
    );
  }
  return value;
}

export function adminBodyBoolean(
  body: Body,
  field: string,
  fallback: boolean,
): boolean {
  const value = body[field];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new AdminHttpError(400, 'invalid_body', `${field} must be a boolean`);
  }
  return value;
}
