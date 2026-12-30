// Facade admission composes grant, applied account cut and link health before
// the tenant transaction; only the tenant owner may confirm/mint session state.
import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalJson } from '#engine/canonical.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  accountAuthPublication,
  authUnavailable,
  requireAccountAuth,
} from '#engine/tenant/account-auth.ts';
import { AccountAuthClock } from '#engine/tenant/auth-clock.ts';
import type {
  PreparedIngressAuthority,
  SessionAttempt,
} from '#engine/tenant/ingress.ts';
import { requireSessionAuthority } from '#engine/tenant/session-authority.ts';
import {
  localRestoreReplacement,
  sealedArchiveDenial,
} from '#engine/facade/restore-log.ts';
import { localpartOf } from '#engine/tenant/auth.ts';
import {
  authorityPublication,
  stableAuthorityEpoch,
} from './authority-publication.ts';
import { type DirectoryReplica, DirectoryReplicas } from './directory.ts';
import type { NodeIdentity } from './identity.ts';
import { receivedFence } from './journal.ts';
import { noticeHeads } from './notices.ts';
import { type Pairings, retiredFacadeIncarnations } from './pairing.ts';
import { type Cut, LinkError } from './protocol.ts';

/** One poll cadence for the next contact, one for reconciliation jitter. */
export function pollDeliveryWindowMs(pollseconds: number): number {
  return 2 * pollseconds * 1000;
}

export class AuthLinkHealth {
  private readonly delivery = new Map<string, {
    until: number;
    timer?: ReturnType<typeof setTimeout>;
    waiters: Set<() => void>;
  }>();
  private readonly connections = new Map<
    AbortSignal,
    { pairing: string; heads: Map<string, Cut> }
  >();
  private readonly declarations = new Map<
    string,
    Map<string, { at: number; head: Cut }>
  >();

  constructor(
    private readonly settings: { notify: string; pollseconds: number },
  ) {}

  connected(pairing: string, signal: AbortSignal): void {
    if (signal.aborted || this.connections.has(signal)) return;
    this.connections.set(signal, { pairing, heads: new Map() });
    signal.addEventListener('abort', () => {
      this.connections.delete(signal);
      if (!this.canDeliver(pairing)) this.deliveryLost(pairing);
    }, { once: true });
  }

  private deliveryAt(pairing: string) {
    const held = this.delivery.get(pairing) ?? {
      until: 0,
      waiters: new Set<() => void>(),
    };
    this.delivery.set(pairing, held);
    return held;
  }

  /** Poll has no disconnect event. A subscribed, remotely missing cut
   * needs a one-shot notification when authenticated contact expires. */
  reconciled(pairing: string): void {
    if (this.settings.notify !== 'poll') return;
    const held = this.deliveryAt(pairing);
    held.until = performance.now() +
      pollDeliveryWindowMs(this.settings.pollseconds);
    this.armDeliveryExpiry(pairing);
  }

  canDeliver(pairing: string): boolean {
    return this.settings.notify === 'poll'
      ? performance.now() < (this.delivery.get(pairing)?.until ?? 0)
      : [...this.connections].some(([signal, connection]) =>
        !signal.aborted && connection.pairing === pairing
      );
  }

  onDeliveryLoss(pairing: string, wake: () => void): () => void {
    const held = this.deliveryAt(pairing);
    held.waiters.add(wake);
    this.armDeliveryExpiry(pairing);
    return () => {
      held.waiters.delete(wake);
      if (!held.waiters.size) {
        clearTimeout(held.timer);
        held.timer = undefined;
        if (!this.canDeliver(pairing)) this.delivery.delete(pairing);
      }
    };
  }

  private deliveryLost(pairing: string): void {
    const held = this.delivery.get(pairing);
    if (!held) return;
    for (const wake of held.waiters) wake();
    if (!held.waiters.size) this.delivery.delete(pairing);
  }

  private armDeliveryExpiry(pairing: string): void {
    const held = this.delivery.get(pairing);
    if (this.settings.notify !== 'poll' || !held?.waiters.size) return;
    clearTimeout(held.timer);
    held.timer = setTimeout(() => {
      held.timer = undefined;
      if (this.canDeliver(pairing)) this.armDeliveryExpiry(pairing);
      else this.deliveryLost(pairing);
    }, Math.ceil(held.until - performance.now()));
  }

  observe(pairing: string, raw: unknown, now = Date.now()): void {
    this.reconciliation()(pairing, raw, now);
  }

  /** Capture before the request's first await. Delayed pages may raise the
   * required cut, but cannot certify a connection opened after they arrived. */
  reconciliation(): (pairing: string, raw: unknown, now?: number) => void {
    const connections = [...this.connections];
    return (pairing, raw, now = Date.now()) => {
      this.observeHeads(pairing, raw, now, connections);
    };
  }

  private observeHeads(
    pairing: string,
    raw: unknown,
    now: number,
    connections: Array<[
      AbortSignal,
      { pairing: string; heads: Map<string, Cut> },
    ]>,
  ): void {
    const heads = new Map<string, Cut>();
    for (const entry of noticeHeads(raw)) {
      if (
        entry.source !== 'home' || entry.incarnation !== pairing ||
        heads.has(entry.stream)
      ) {
        throw new LinkError(
          'LINK_IDENTITY_MISMATCH',
          'invalid home reconciliation heads',
          403,
        );
      }
      heads.set(entry.stream, entry.head);
    }
    // Concurrent pages can arrive out of order. Older captures never
    // lower the already observed required cut or hide a newly declared stream.
    const prior = this.declarations.get(pairing) ??
      new Map<string, { at: number; head: Cut }>();
    for (const [scope, next] of heads) {
      const held = prior.get(scope)?.head;
      if (held && next.sequence === held.sequence && next.hash !== held.hash) {
        throw new LinkError(
          'LINK_DIVERGED',
          'home reconciliation head changed',
        );
      }
    }
    for (const [scope, next] of heads) {
      if (!scope.startsWith('auth:') && !scope.startsWith('roaming:')) continue;
      const held = prior.get(scope)?.head;
      if (!held || next.sequence >= held.sequence) {
        prior.set(scope, { at: now, head: next });
      }
    }
    this.declarations.set(pairing, prior);
    for (const [signal, connection] of connections) {
      if (
        signal.aborted || connection.pairing !== pairing ||
        this.connections.get(signal) !== connection
      ) continue;
      for (const [scope, head] of heads) {
        const held = connection.heads.get(scope);
        if (!held || head.sequence >= held.sequence) {
          connection.heads.set(scope, head);
        }
      }
    }
  }

  roamingHead(pairing: string, stream: string): Cut | undefined {
    return this.declarations.get(pairing)?.get(stream)?.head;
  }

  ready(
    pairing: string,
    scope: string,
    applied: Cut,
    now = Date.now(),
  ): boolean {
    const declaration = this.declarations.get(pairing)?.get(scope);
    const target = declaration?.head;
    if (
      !declaration || !target || target.sequence === 0 ||
      applied.sequence < target.sequence ||
      (applied.sequence === target.sequence && applied.hash !== target.hash)
    ) return false;
    // Poll has no live connection to observe closing. Its existing configured
    // cadence bounds the observation; no independent auth timeout is invented.
    return this.settings.notify === 'poll'
      ? now >= declaration.at &&
        now - declaration.at <= this.settings.pollseconds * 1000
      : [...this.connections].some(([signal, connection]) => {
        const observed = connection.heads.get(scope);
        return connection.pairing === pairing && !signal.aborted &&
          observed?.sequence === target.sequence &&
          observed.hash === target.hash;
      });
  }
}

type RequestInventory = {
  pairing: string;
  revision: number;
  view: Promise<DirectoryReplica | null>;
  current: () => boolean;
};

type AuthRequest = {
  inventories?: WeakMap<FacadeAuth, RequestInventory>;
  authorities?: WeakMap<FacadeAuth, RequestAuthority>;
};
type RequestAuthority = {
  epoch: number;
  capture: Promise<Awaited<ReturnType<FacadeAuth['capture']>>>;
};
const authRequest = new AsyncLocalStorage<AuthRequest>();

export function facadeAuthRequest<A extends Deno.Addr>(
  handle: Deno.ServeHandler<A>,
): Deno.ServeHandler<A> {
  return function handleAuthRequest(request, info) {
    // Authentication middleware and endpoint work share one request, but
    // detached work must not retain its inventory past handler completion.
    const scope: AuthRequest = {
      inventories: new WeakMap(),
      authorities: new WeakMap(),
    };
    return authRequest.run(scope, async () => {
      try {
        return await handle(request, info);
      } finally {
        scope.inventories = undefined;
        scope.authorities = undefined;
      }
    });
  };
}

export function homeSessionIngress(server: Database, serverName: string) {
  return {
    async prepare(session?: SessionAttempt): Promise<PreparedIngressAuthority> {
      const retired = session && !session.refresh
        ? await retiredFacadeIncarnations(server, serverName)
        : null;
      return {
        sessionRetirement: retired?.size
          ? { side: 'home', retired }
          : undefined,
        check: () => Promise.resolve(),
      };
    },
  };
}

export class FacadeAuth {
  private readonly clock = new AccountAuthClock();
  private readonly publication;
  constructor(
    private readonly server: Database,
    private readonly pairings: Pairings,
    private readonly node: NodeIdentity,
    private readonly health: AuthLinkHealth,
    private readonly settings: {
      replicatecredentials: boolean;
      allowstaleauth: boolean;
      authmaxstalehours: number;
    },
  ) {
    this.publication = authorityPublication(server);
  }

  async prepare(session?: SessionAttempt): Promise<PreparedIngressAuthority> {
    // Passive replication reads still work before activation. Explicit auth or
    // user-domain intents consume admission; unknown tokens keep their normal401.
    const received = receivedFence(this.server);
    const sealedReplacement = await localRestoreReplacement(this.server);
    const archiveDenial = sealedReplacement && session &&
        await sealedArchiveDenial(
          this.server,
          sealedReplacement,
          session.hash,
          session.refresh,
        )
      ? session
      : undefined;
    const admission = await this.captureRequestAuthority(received).catch(() =>
      null
    );
    const prepared: PreparedIngressAuthority = {
      check: async (conn, intent) => {
        const domain = intent.kind === 'domain' ||
          intent.kind === 'domain-read';
        const unavailable: () => never = () => {
          if (!domain && intent.kind !== 'openid') {
            return authUnavailable();
          }
          throw new MatrixError(
            503,
            'M_UNAVAILABLE',
            'domain snapshot unavailable',
          );
        };
        if (intent.kind === 'openid') {
          if (!admission) unavailable();
          const held = await conn.query(
            'SELECT localpart FROM openid_tokens WHERE token_hash=?',
            [intent.hash],
          );
          // A missing legacy digest is known absent only after the selected
          // inventories are complete. The bearer is never a client session.
          const inventoryCurrent = admission.inventoryCurrent;
          if (!held.length && (!admission.inventory || !inventoryCurrent())) {
            unavailable();
          }
          const accounts = held.length
            ? held
            : admission.inventory!.users.map((user) => ({
              localpart: localpartOf(user),
            }));
          for (const account of accounts) {
            await prepared.check(conn, {
              kind: 'domain',
              localpart: String(account.localpart),
              feature: 'openid',
            });
          }
          if (!held.length && !inventoryCurrent()) unavailable();
          return;
        }
        let localpart: string;
        if (intent.kind === 'session') {
          await requireSessionAuthority(
            conn,
            intent.hash,
            intent.refresh,
            sealedReplacement === undefined
              ? undefined
              : { side: 'facade', sealedReplacement, archiveDenial },
          );
          const [session] = await conn.query(
            'SELECT localpart FROM session_authority WHERE hash=? AND refresh=?',
            [intent.hash, intent.refresh ? 1 : 0],
          );
          if (!session) {
            const [unbound] = await conn.query(
              `SELECT localpart FROM ${
                intent.refresh ? 'refresh_tokens' : 'access_tokens'
              } WHERE token=?`,
              [intent.hash],
            );
            if (unbound) authUnavailable();
            return;
          }
          localpart = String(session.localpart);
        } else localpart = intent.localpart;
        if (
          !admission ||
          (intent.kind === 'password' && !this.settings.replicatecredentials)
        ) unavailable();
        const scope = (domain ? 'domain:@' : 'auth:@') +
          localpart + ':' + this.node.server;
        const cut = admission.scopes.find((row) => row.scope === scope);
        const current = () =>
          received('home', {
            source: 'home',
            incarnation: admission.pairing,
            stream: scope,
          });
        // Ordinary domain reads need completed bootstrap, not a drained newer
        // suffix. The tenant owner publishes each register atomically. Mutations
        // retain current receive/admission fences; auth retains its own policy.
        if (
          !cut ||
          (domain
            ? cut.ready !== 1 || cut.pending_hash !== null ||
              Number(cut.source_cut) < 1 ||
              (intent.kind === 'domain' &&
                (!current() || Number(cut.received) !== Number(cut.applied) ||
                  cut.received_hash !== cut.applied_hash)) ||
              (intent.feature === 'filters' && cut.filters_ready !== 1) ||
              (intent.feature === 'openid' && cut.openid_ready !== 1) ||
              (intent.feature === 'backups' && cut.backups_ready !== 1) ||
              (intent.feature === 'pushers' && cut.pushers_ready !== 1) ||
              (intent.feature === 'notifications' &&
                cut.notifications_ready !== 1) ||
              (intent.feature === 'schedules' && cut.schedules_ready !== 1)
            : cut.ready !== 1 && cut.pending_hash === null)
        ) {
          unavailable();
        }
        const [activation] = await conn.query(
          'SELECT a.revision,c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
          [admission.pairing],
        );
        if (
          !activation || activation.revision !== admission.control.revision ||
          activation.signed_json !== admission.control.signed_json
        ) unavailable();
        if (domain) {
          // Bootstrap completeness is independent of password replication and
          // link freshness. Recheck its account/control binding in this file.
          const [selected] = await conn.query(
            'SELECT pairing,grant_revision,owner_revision FROM account_auth_snapshots WHERE localpart=?',
            [localpart],
          );
          if (
            selected?.pairing !== admission.pairing ||
            Number(selected.grant_revision) !== admission.grantRevision ||
            Number(selected.owner_revision) !== Number(activation.revision) ||
            (intent.kind === 'domain' && !current())
          ) unavailable();
          return;
        }
        const binding = {
          pairing: admission.pairing,
          grantRevision: admission.grantRevision,
          ownerRevision: Number(activation.revision),
        };
        // Read the publication and installed cut from this same owner commit.
        // The asynchronously projected server scope must not select a different
        // tenant snapshot for permissive authentication.
        const publication = await accountAuthPublication(
          conn,
          localpart,
          binding,
        );
        await requireAccountAuth(
          conn,
          localpart,
          {
            ...binding,
            sourceCut: publication.sourceCut,
          },
          this.settings,
          current() && cut.ready === 1 && cut.pending_hash === null &&
            Number(cut.source_cut) === publication.sourceCut &&
            Number(cut.applied) === publication.sequence &&
            cut.applied_hash === publication.hash &&
            Number(cut.received) === Number(cut.applied) &&
            cut.received_hash === cut.applied_hash &&
            this.health.ready(admission.pairing, scope, {
              sequence: Number(cut.applied),
              hash: String(cut.applied_hash),
            }),
          intent.kind === 'password',
          Date.now(),
          this.clock,
          intent.kind === 'session' ? intent.clock : undefined,
        );
      },
    };
    return prepared;
  }

  private directoryInventory(
    pairing: string,
    revision: number,
    received: ReturnType<typeof receivedFence>,
  ): RequestInventory {
    const inventories = authRequest.getStore()?.inventories;
    const existing = inventories?.get(this);
    if (existing?.pairing === pairing && existing.revision === revision) {
      return existing;
    }
    // The directory owner proves the complete selected user set. Imported auth
    // rows alone cannot prove absence: another user's private stream may lag.
    // Missing inventory affects only OpenID absence, not independent auth work.
    const inventory = {
      pairing,
      revision,
      view: new DirectoryReplicas(this.server, this.pairings, this.node.server)
        .pairedSnapshot(pairing).catch(() => null),
      // Keep the fence captured for this read, not a later tenant transaction's
      // fence. A newly received directory invalidates the older absence proof.
      current: () =>
        received('home', {
          source: 'home',
          incarnation: pairing,
          stream: 'directory',
        }),
    };
    inventories?.set(this, inventory);
    return inventory;
  }

  private async captureRequestAuthority(
    received: ReturnType<typeof receivedFence>,
  ) {
    const authorities = authRequest.getStore()?.authorities;
    const epoch = stableAuthorityEpoch(this.publication);
    if (!authorities || epoch === undefined) {
      return await this.capture(received);
    }
    const held = authorities.get(this);
    const reuse = held?.epoch === epoch;
    const view = reuse ? held : { epoch, capture: this.capture(received) };
    if (!reuse) authorities.set(this, view);
    try {
      const admission = await view.capture;
      if (stableAuthorityEpoch(this.publication) === epoch) {
        if (!reuse) return admission;
        // Readiness and stream heads can change independently of authority.
        const scopes = await this.server.tx(
          function captureCurrentScopes(conn) {
            return authScopes(conn, admission.pairing);
          },
        );
        if (stableAuthorityEpoch(this.publication) === epoch) {
          return { ...admission, scopes };
        }
      }
    } catch (error) {
      if (authorities.get(this) === view) authorities.delete(this);
      throw error;
    }
    return await this.capture(received);
  }

  private async capture(received: ReturnType<typeof receivedFence>) {
    const grant = await this.pairings.active();
    const pairing = grant.body.transcript.body.context.id;
    const directory = this.directoryInventory(
      pairing,
      grant.body.revision,
      received,
    );
    const inventory = await directory.view;
    return await this.server.tx(async (conn) => {
      const [binding] = await conn.query(
        "SELECT state,grant_json FROM facade_pairings WHERE id=? AND side='facade'",
        [pairing],
      );
      if (
        binding?.state !== 'paired' ||
        binding.grant_json !== canonicalJson(grant)
      ) authUnavailable();
      const [control] = await conn.query(
        'SELECT a.revision,c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
        [pairing],
      );
      if (!control) authUnavailable();
      const body = JSON.parse(String(control.signed_json)).body;
      const selected = body.nodes.find((node: { node: string }) =>
        node.node === this.node.node
      );
      if (
        body.grantRevision !== grant.body.revision ||
        selected?.incarnation !== this.node.incarnation
      ) authUnavailable();
      const scopes = await authScopes(conn, pairing);
      return {
        pairing,
        grantRevision: grant.body.revision,
        control,
        scopes,
        inventory,
        inventoryCurrent: directory.current,
      };
    });
  }
}

function authScopes(conn: Conn, pairing: string) {
  return conn.query(
    "SELECT s.scope,s.source_cut,s.ready,s.pending_hash,j.received,j.received_hash,j.applied,j.applied_hash,EXISTS(SELECT 1 FROM facade_scopes f WHERE f.incarnation=s.incarnation AND f.scope='filters:'||substr(s.scope,8) AND f.ready=1) AS filters_ready,EXISTS(SELECT 1 FROM facade_scopes o WHERE o.incarnation=s.incarnation AND o.scope='openid:'||substr(s.scope,8) AND o.ready=1) AS openid_ready,EXISTS(SELECT 1 FROM facade_scopes b WHERE b.incarnation=s.incarnation AND b.scope='backups:'||substr(s.scope,8) AND b.ready=1) AS backups_ready,EXISTS(SELECT 1 FROM facade_scopes p WHERE p.incarnation=s.incarnation AND p.scope='pushers:'||substr(s.scope,8) AND p.ready=1) AS pushers_ready,EXISTS(SELECT 1 FROM facade_scopes n WHERE n.incarnation=s.incarnation AND n.scope='notifications:'||substr(s.scope,8) AND n.ready=1) AS notifications_ready,EXISTS(SELECT 1 FROM facade_scopes d WHERE d.incarnation=s.incarnation AND d.scope='schedules:'||substr(s.scope,8) AND d.ready=1) AS schedules_ready FROM facade_scopes s JOIN facade_streams j ON j.incarnation=s.incarnation AND j.stream=s.scope AND j.peer='home' AND j.direction='in' AND j.source='home' WHERE s.incarnation=? AND (s.scope LIKE 'auth:%' OR s.scope LIKE 'domain:%')",
    [pairing],
  );
}
