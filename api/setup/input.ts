import { AdminHttpError } from '#engine/admin/errors.ts';
import { splitServerName } from '#engine/federation/server-name.ts';

export function setupInputError(message: string) {
  return new AdminHttpError(400, 'invalid_body', message);
}

export function setupText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw setupInputError(`${label} is required`);
  }
  return value.trim();
}

export function setupDomain(value: unknown): string {
  const domain = setupText(value, 'Matrix domain');
  try {
    const { host, port } = splitServerName(domain);
    if (
      port === null && host === domain && domain.includes('.') &&
      domain.split('.').every((label) =>
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)
      )
    ) return domain;
  } catch {
    // Expose the expected input, not internal discovery diagnostics.
  }
  throw setupInputError('Enter a Matrix DNS domain without a scheme or port');
}

export function setupHttpsUrl(value: unknown, label: string): URL {
  const raw = setupText(value, label);
  const url = URL.parse(raw);
  if (
    !raw.startsWith('https://') || !url || url.username || url.password ||
    url.search || url.hash
  ) throw setupInputError(`${label} must be an HTTPS address`);
  return url;
}
