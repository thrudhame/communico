import type { Config } from '#engine/config.ts';
import { setupInputError } from './input.ts';

function bindsOverlap(left: string, right: string): boolean {
  const a = left.toLowerCase().replace(/^\[|\]$/g, '');
  const b = right.toLowerCase().replace(/^\[|\]$/g, '');
  return a === b || a === '0.0.0.0' || a === '::' ||
    b === '0.0.0.0' || b === '::';
}

export function validateHomeListeners(
  { admin, federation, server }: Config,
  setupAddress: { hostname: string; port: number },
  userId?: string,
) {
  if (
    (userId !== undefined && !admin.users.includes(userId)) ||
    !admin.http.bind || !admin.http.port
  ) {
    throw setupInputError(
      'Environment settings prevent signing in as the first admin',
    );
  }
  if (
    admin.http.port === server.port ||
    (federation.enabled && (
      federation.port === admin.http.port || federation.port === server.port
    ))
  ) {
    throw setupInputError(
      'Matrix, federation and Admin UI must use different ports',
    );
  }
  try {
    Deno.listen({ hostname: admin.http.bind, port: admin.http.port }).close();
  } catch (error) {
    // Only the temporary listener's address can be reused after it drains.
    if (
      !(error instanceof Deno.errors.AddrInUse &&
        admin.http.port === setupAddress.port &&
        bindsOverlap(admin.http.bind, setupAddress.hostname))
    ) throw setupInputError('Cannot listen on that Admin UI address and port');
  }
  if (federation.enabled) {
    try {
      Deno.statSync(federation.cert);
      Deno.statSync(federation.key);
    } catch {
      throw setupInputError(
        'Configure the federation TLS certificate and key, or leave federation off',
      );
    }
  }
}
