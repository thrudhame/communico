import { type Config, config } from '#engine/config.ts';
import type { Database } from '#engine/store/db.ts';
import { cidrContains, parseCidr, parseIp } from '#engine/preview/cidr.ts';
import { UpstreamError } from './upstream-error.ts';

export type AddressCheck = (ip: string) => void;

export class OutboundAddressRefusal extends UpstreamError {
  constructor() {
    super('validation', {
      phase: 'egress-policy',
      reason: 'address blocked by outbound policy',
    });
  }
}

export function addressIdentity(raw: string): string | null {
  const ip = parseIp(raw);
  if (ip === null) return null;
  if (ip.version === 4 || ip.addr >> 32n === 0xffffn) {
    return [24n, 16n, 8n, 0n].map((shift) => (ip.addr >> shift) & 255n)
      .join('.');
  }
  return Array.from(
    { length: 8 },
    (_, index) => ((ip.addr >> BigInt((7 - index) * 16)) & 65535n).toString(16),
  ).join(':');
}

const homeChecks = new WeakMap<Database, (identity: string) => boolean>();

// Facade startup binds the durable observations before making any request.
export function bindHomeAddresses(
  server: Database,
  contains: (identity: string) => boolean,
): void {
  homeChecks.set(server, contains);
}

export function addressRules(
  blocklist: readonly string[],
  allowlist: readonly string[],
  isHome?: (identity: string, raw: string) => boolean,
): AddressCheck {
  const blocked = blocklist.map((c) => parseCidr(c)!);
  const allowed = allowlist.map((c) => parseCidr(c)!);
  return (ip) => {
    const identity = addressIdentity(ip);
    if (
      identity === null || identity === '0.0.0.0' ||
      identity === '0:0:0:0:0:0:0:0' || isHome?.(identity, ip) ||
      (blocked.some((c) => cidrContains(c, ip)) &&
        !allowed.some((c) => cidrContains(c, ip)))
    ) throw new OutboundAddressRefusal();
  };
}

type Purpose = 'server' | 'location' | 'push' | 'preview';
const policies = new WeakMap<
  Config,
  WeakMap<Database, Record<Purpose, AddressCheck>>
>();

export function outboundCheck(
  server: Database,
  purpose: Purpose = 'server',
): AddressCheck {
  const cfg = config();
  let perServer = policies.get(cfg);
  if (!perServer) policies.set(cfg, perServer = new WeakMap());
  let compiled = perServer.get(server);
  if (!compiled) {
    const { egress, facade, media, push, preview } = cfg;
    const aliases = [
      ...egress.allowlist,
      ...media.allowlist,
      ...push.allowlist,
    ];
    const configuredHome = facade.homecidrs.map((c) => parseCidr(c)!);
    const isHome = (ip: string) => homeChecks.get(server)?.(ip) === true;
    const ranges = cfg.server.role === 'facade'
      ? [...egress.blocklist, ...facade.homecidrs]
      : egress.blocklist;
    compiled = {
      server: addressRules(ranges, aliases, isHome),
      // Preserve scoped legacy blocklist keys. Allowlist aliases intentionally
      // feed the single server-to-server exception list, not URL previews.
      location: addressRules([...ranges, ...media.blocklist], aliases, isHome),
      push: addressRules([...ranges, ...push.blocklist], aliases, isHome),
      preview: addressRules(
        preview.blocklist,
        preview.allowlist,
        (ip, raw) =>
          isHome(ip) || (cfg.server.role === 'facade' &&
            configuredHome.some((c) =>
              cidrContains(c, raw) || cidrContains(c, ip)
            )),
      ),
    };
    perServer.set(server, compiled);
  }
  return compiled[purpose];
}
