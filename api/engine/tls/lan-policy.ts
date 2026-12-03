import { isIP } from 'node:net';
import { parseIp } from '#engine/preview/cidr.ts';
import type { Config } from '#engine/config-schema.ts';

export function privateLanBind(bind: string): boolean {
  if (!isIP(bind) || bind.includes('%')) return false;
  const ip = parseIp(bind);
  if (!ip) return false;
  if (ip.version === 6) return ip.addr >> 121n === 0x7en;
  return ip.addr >> 24n === 10n || ip.addr >> 20n === 0xac1n ||
    ip.addr >> 16n === 0xc0a8n;
}

export function distinctLanLink(origin: string, publicName: string): boolean {
  try {
    const { protocol, hostname } = new URL(origin);
    const linkName = hostname.replace(/\.$/, '');
    return protocol === 'https:' && !!linkName &&
      !linkName.startsWith('[') && !isIP(linkName) &&
      linkName !== publicName.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
}

export function lanHttpsProblems(config: Partial<Config>): string[] {
  const bind = config.lanhttps?.bind;
  if (!bind) return [];
  const problems: string[] = [];
  if (!privateLanBind(bind)) {
    problems.push(
      'config: lanhttps.bind requires a concrete RFC1918 or ULA address',
    );
  }
  if (config.server?.role !== 'home' || config.facade?.acme !== 'production') {
    problems.push('config: lanhttps requires home with production managed TLS');
  }
  if (
    config.facade?.url && config.server?.name &&
    !distinctLanLink(config.facade.url, config.server.name)
  ) {
    problems.push(
      'config: lanhttps requires a distinct DNS hostname for the authenticated facade link',
    );
  }
  if (
    config.lanhttps.port !== undefined &&
    (config.lanhttps.port === config.server?.port ||
      (config.federation?.enabled &&
        config.lanhttps.port === config.federation.port))
  ) {
    problems.push('config: lanhttps.port conflicts with a home listener');
  }
  return problems;
}
