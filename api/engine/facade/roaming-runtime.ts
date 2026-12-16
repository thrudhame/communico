import { splitId } from '#engine/ids.ts';
import { bindRoamingAuthority, type Tenant } from '#engine/tenant/index.ts';
import type { Database } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { Journal } from './journal.ts';
import type { Pairings } from './pairing.ts';
import type { NodeIdentity } from './identity.ts';
import { isRoamingStream, type Stream } from './protocol.ts';
import type { ReplicaReadiness } from './readiness.ts';
import { RoamingCuts } from './roaming.ts';

type Links = {
  journal: Journal;
  readiness: ReplicaReadiness;
  connected(): boolean;
  wake(streams: readonly Stream[]): void;
  failed?(error: unknown, stream?: Stream): void;
  schedulePublication?(): void;
  peerReceiptHead?: Parameters<RoamingCuts['admission']>[0]['peerReceiptHead'];
};

/** Home owns the outbound worker and can observe delivery loss directly. */
export class HomeLinkHealth {
  private readonly healthy = new Set<string>();
  private readonly waiters = new Map<string, Set<() => void>>();

  canDeliver(pairing: string): boolean {
    return this.healthy.has(pairing);
  }

  onDeliveryLoss(pairing: string, wake: () => void): () => void {
    const waiters = this.waiters.get(pairing) ?? new Set<() => void>();
    waiters.add(wake);
    this.waiters.set(pairing, waiters);
    return () => {
      if (waiters.delete(wake) && !waiters.size) this.waiters.delete(pairing);
    };
  }

  setHealthy(pairing: string, healthy: boolean): void {
    if (healthy) this.healthy.add(pairing);
    else if (this.healthy.delete(pairing)) {
      for (const wake of [...(this.waiters.get(pairing) ?? [])]) wake();
    }
  }
}

/** Local roaming facts need a journal append before they can wake transport.
 * Inbound receipt streams already address transport or the apply owner. */
export function dispatchRoamingWake(
  streams: readonly Stream[],
  publish: () => void,
  notify: (streams: readonly Stream[]) => void,
  localSource?: string,
): void {
  const needsPublication = (stream: Stream) =>
    (localSource === undefined || stream.source === localSource) &&
    isRoamingStream(stream);
  if (streams.some(needsPublication)) publish();
  const pending = streams.filter((stream) => !needsPublication(stream));
  if (pending.length) notify(pending);
}

export function shouldBindRoamingAuthority(
  compatibleFacade: boolean,
  bound: boolean,
  current: ReadonlySet<string>,
  selected: ReadonlySet<string>,
): boolean {
  return (compatibleFacade && !bound) || current.size !== selected.size ||
    [...selected].some((localpart) => !current.has(localpart));
}

/** Only the first applied auth export for an account needs a bootstrap wake. */
export function needsAuthBootstrapWake(
  selected: ReadonlySet<string>,
  stream: string,
  serverName: string,
): boolean {
  if (!stream.startsWith('auth:@')) return false;
  const { localpart, server } = splitId(stream.slice('auth:'.length));
  return server === serverName && localpart !== '' && !selected.has(localpart);
}

/** A received auth record may still be waiting to apply on the Facade. */
export async function selectAppliedAuthExports(
  server: Database,
  journal: Pick<Journal, 'acknowledgedAll'>,
  peer: string,
  pairing: string,
  serverName: string,
): Promise<string[]> {
  const prefix = 'auth:@';
  const suffix = ':' + serverName;
  const rows = await server.query(
    "SELECT scope FROM facade_exports WHERE peer=? AND incarnation=? AND scope LIKE 'auth:@%' ORDER BY scope",
    [peer, pairing],
  );
  const streams = rows.map(({ scope }) => String(scope)).filter((scope) =>
    scope.endsWith(suffix)
  ).map((stream) => ({ source: 'home', incarnation: pairing, stream }));
  const acknowledgments = await journal.acknowledgedAll(peer, streams);
  return acknowledgments.filter(({ applied }) => applied.sequence > 0).map(
    ({ stream }) => stream.slice(prefix.length, -suffix.length),
  );
}

/** Production selection lives on the existing auth export/apply owners. A
 * facade snapshot is only eligible to reply once the signed home device
 * bootstrap has actually applied. */
export class RoamingRuntime {
  #compatible: boolean | undefined;
  #binding = new AbortController();
  #base: RoamingCuts;
  #admissionCuts?: RoamingCuts;
  #selected: ReadonlySet<string> = new Set();
  #pinned = new Set<string>();
  #refreshing = Promise.resolve();
  #closed = false;

  constructor(
    private readonly store: Store,
    private readonly tenant: Tenant,
    private readonly pairings: Pairings,
    readonly pairing: string,
    private readonly peer: string,
    private readonly links: Links,
    private readonly node?: NodeIdentity,
  ) {
    this.#base = new RoamingCuts(store, tenant, pairings, node);
  }

  hello(compatible: boolean) {
    if (this.#compatible === compatible) return;
    this.#compatible = compatible;
    this.#binding.abort();
    this.#binding = new AbortController();
    if (compatible && this.node) this.updateAdmission(this.#selected);
    this.links.readiness.bindingChanged();
  }

  close() {
    this.#closed = true;
    this.#pinned.clear();
    this.hello(false);
    bindRoamingAuthority(this.tenant, undefined);
  }

  private status() {
    if (this.#compatible === false) return 'fenced' as const;
    return this.#compatible && this.links.connected()
      ? 'connected' as const
      : 'disconnected' as const;
  }

  private cuts(selected: ReadonlySet<string>) {
    return new RoamingCuts(this.store, this.tenant, this.pairings, this.node, {
      pairing: this.pairing,
      selected,
      devices: true,
      keys: true,
      inbox: true,
      complete: true,
    });
  }

  private async selection() {
    if (this.node) {
      const tenant = await this.store.tenant(this.tenant.serverName);
      const grant = await this.pairings.active();
      return (await tenant.query(
        'SELECT localpart FROM account_auth_snapshots WHERE pairing=? AND grant_revision=? ORDER BY localpart',
        [this.pairing, grant.body.revision],
      )).map((row) => String(row.localpart));
    }
    return await selectAppliedAuthExports(
      await this.store.server(),
      this.links.journal,
      this.peer,
      this.pairing,
      this.tenant.serverName,
    );
  }

  refresh() {
    // Auth application and publication can both ask for a fresh selection.
    // An earlier snapshot must never overwrite one installed by a later read.
    const refreshed = this.#refreshing.then(() => this.refreshSelection());
    this.#refreshing = refreshed.then(() => {}, () => {});
    return refreshed;
  }

  needsAuthWake(stream: string): boolean {
    return needsAuthBootstrapWake(
      this.#selected,
      stream,
      this.tenant.serverName,
    );
  }

  private async refreshSelection() {
    if (this.#closed) return;
    const selected = new Set<string>();
    for (const localpart of await this.selection()) {
      if (
        !this.node || await this.#base.selectedByHome(this.pairing, localpart)
      ) {
        selected.add(localpart);
      }
    }
    if (this.#closed) return;
    const added = [...selected].some((localpart) =>
      !this.#selected.has(localpart)
    );
    this.updateAdmission(selected);
    if (added && this.#compatible === true) this.links.schedulePublication?.();
  }

  private updateAdmission(selected: ReadonlySet<string>) {
    if (
      !shouldBindRoamingAuthority(
        !!this.node && this.#compatible === true,
        this.#admissionCuts !== undefined,
        this.#selected,
        selected,
      )
    ) return;
    this.#selected = selected;
    this.#admissionCuts = this.cuts(selected);
    const status = () => this.status();
    const signal = () => this.#binding.signal;
    bindRoamingAuthority(
      this.tenant,
      this.#admissionCuts.admission({
        ...this.links,
        status,
        binding: signal,
        inboxLink: signal,
      }),
    );
  }

  async apply(stream: Stream) {
    // Selection on the facade initially consists of the applied home auth
    // snapshot, so the first home v3 cut can establish roaming selection.
    const cuts = this.#compatible === false
      ? this.#base
      : this.cuts(new Set(await this.selection()));
    const applied = await cuts.apply(
      this.links.journal,
      stream,
      this.pairing,
      this.links.wake,
    );
    if (applied) {
      await this.refresh().catch((error) => this.links.failed?.(error, stream));
      this.links.readiness.applied(this.pairing, stream.stream);
    }
    return applied;
  }

  async deviceSelection(stream: Stream, revision?: number) {
    if (this.#compatible === false) return false;
    const grant = this.node
      ? await this.pairings.active()
      : (await this.pairings.connection(this.pairing)).grant;
    if (
      !grant || (revision !== undefined && grant.body.revision !== revision)
    ) {
      return false;
    }
    return this.cuts(new Set(await this.selection())).deviceSelection(
      this.pairing,
      grant.body.revision,
      stream,
    );
  }

  async publish(changed: (streams: readonly Stream[]) => void) {
    await this.refresh();
    const cuts = this.#admissionCuts;
    if (this.#compatible !== true || !cuts) {
      return await this.#base.publish(this.pairing, changed);
    }
    for (const localpart of this.#selected) {
      if (this.#pinned.has(localpart)) continue;
      await cuts.pin(this.pairing, localpart);
      if (!this.#closed) this.#pinned.add(localpart);
    }
    return await cuts.publish(this.pairing, changed);
  }
}
