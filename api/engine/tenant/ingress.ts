// The composition supplies ingress authority; domain owners enforce it using
// their current connection, before any consuming read or session mutation.
import type { Conn } from '#engine/store/db.ts';
import type { AuthClockAttempt } from '#engine/tenant/auth-clock.ts';
import type { PortableTokenPayload } from './portable-tokens.ts';
import type { SessionRetirement } from './session-authority.ts';

export type AuthIntent =
  | {
    kind: 'session';
    hash: string;
    refresh: boolean;
    clock?: AuthClockAttempt;
    portableToken?: PortableTokenPayload | null;
  }
  | { kind: 'password'; localpart: string }
  | { kind: 'account'; localpart: string }
  | {
    kind: 'domain' | 'domain-read';
    localpart: string;
    feature?:
      | 'filters'
      | 'openid'
      | 'backups'
      | 'pushers'
      | 'notifications'
      | 'schedules';
  }
  | { kind: 'openid'; hash: string }
  | { kind: 'device'; localpart: string; deviceId: string };

export type SessionAttempt = Pick<
  Extract<AuthIntent, { kind: 'session' }>,
  'hash' | 'refresh'
>;

export type PreparedIngressAuthority = {
  check(conn: Conn, intent: AuthIntent): Promise<void>;
  sessionRetirement?: SessionRetirement;
};

// Cross-file admission is captured before opening the tenant transaction. The
// prepared check uses only that transaction's connection and local activation.
export type IngressAuthority = PreparedIngressAuthority | {
  prepare(session?: SessionAttempt): Promise<PreparedIngressAuthority>;
};
