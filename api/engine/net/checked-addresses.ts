import { parseIp } from '#engine/preview/cidr.ts';
import { abortable } from './abort.ts';
import type { AddressCheck } from './outbound-policy.ts';
import { UpstreamError } from './upstream-error.ts';

export type ResolveAddresses = (
  host: string,
  signal: AbortSignal,
) => Promise<string[]>;

/** Check each family's answer as it arrives, but only connect after all
 * answers pass. A refusal must not await a different family's DNS timeout. */
export async function checkedAddresses(
  host: string,
  signal: AbortSignal,
  check: AddressCheck,
  resolve?: ResolveAddresses,
): Promise<string[]> {
  signal.throwIfAborted();
  const checked = (ips: string[]) => {
    for (const ip of ips) check(ip);
    return ips;
  };
  if (parseIp(host)) return checked([host]);
  const addresses = await abortable(
    signal,
    () =>
      resolve
        ? resolve(host, signal).then(checked)
        : Promise.all((['A', 'AAAA'] as const).map(async (rr) => {
          let ips: string[];
          try {
            ips = await Deno.resolveDns(host, rr, { signal });
          } catch {
            signal.throwIfAborted();
            return [];
          }
          return checked(ips);
        })).then((families) => families.flat()),
  );
  if (!addresses.length) {
    throw new UpstreamError('transport', {
      phase: 'dns',
      reason: 'could not resolve outbound hostname',
    });
  }
  return addresses;
}
