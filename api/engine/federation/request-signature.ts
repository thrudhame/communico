// One canonical request representation for live authentication and retained
// admission evidence. The exact target includes its original query string.
import { canonicalJson } from '#engine/canonical-json.ts';
import type { Signer } from '#engine/room/signer.ts';
import { abortable } from '#engine/net/abort.ts';
import { buildXMatrixHeader } from './xmatrix.ts';

/** Shared outbound signing only. Policy, discovery, ACLs and dispatch remain
 * with the transport owner. Keep the direct client's decoding/empty-body rules. */
export async function signFederationRequest(
  signer: Signer,
  request: {
    method: string;
    uri: string;
    destination: string;
    body: Uint8Array | null;
  },
  signal?: AbortSignal,
): Promise<string> {
  const origin = signer.serverName;
  const value: Record<string, unknown> = {
    method: request.method,
    uri: request.uri,
    origin,
    destination: request.destination,
  };
  if (request.body !== null) {
    value.content = JSON.parse(new TextDecoder().decode(request.body));
  }
  const signature = await abortable(
    signal,
    () => signer.sign(canonicalJson(value)),
  );
  return buildXMatrixHeader({
    origin,
    destination: request.destination,
    key: signer.keyId,
    signature,
  });
}

export type SignedRequest = {
  method: string;
  uri: string;
  authorization: string | null;
  body: Uint8Array;
};

export function requestCanonical(
  destination: string,
  request: SignedRequest,
  origin: string,
): string {
  const value: Record<string, unknown> = {
    method: request.method,
    uri: request.uri,
    origin,
    destination,
  };
  if (request.body.length) {
    value.content = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(request.body),
    );
  }
  return canonicalJson(value);
}
