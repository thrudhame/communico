// Shared module augmentation for pathfinder's open interfaces — endpoint
// handlers read per-request auth state through State.
import type { Tenant } from '#engine/tenant/index.ts';
import type { PortableTokenPayload } from '#engine/tenant/portable-tokens.ts';

declare module '@pathfinder/pathfinder' {
  interface State {
    tenant?: Tenant;
    user?: string;
    token?: string;
    portableToken?: PortableTokenPayload;
    device?: string;
    deviceGeneration?: number;
    // X-Matrix federation: the verified origin server name
    origin?: string;
  }
}

export {};
