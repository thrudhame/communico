// One retrieval strategy for state/auth boundaries. A dense missing set uses
// /state (as Synapse does); sparse or unavailable/incomplete bulk answers use
// bounded /event reads. The caller still owns whole-boundary authorization and
// publication. Nothing returned here is accepted merely because a peer named it.
import type { Pdu } from '#engine/pdu.ts';
import type { StateMap } from '#engine/rulebook/index.ts';
import type { Fetcher, KeyResolver } from './deps.ts';
import { EventSignatureError, identify, verify } from './verify.ts';
import {
  recoverableUpstream,
  upstreamCategory,
} from '#engine/net/upstream-error.ts';
import { settleAll } from '#engine/net/demand.ts';

export type BoundaryEvents = {
  events: Map<string, Pdu>;
  // These sets retain endpoint/verification provenance until the caller decides
  // the whole boundary. A later verified copy clears any prior uncertainty.
  unresolved: Set<string>;
  absent: Set<string>;
  invalid: Set<string>;
};

export async function fetchBoundaryEvents(
  unknown: readonly string[],
  wantedCount: number,
  opts: {
    roomId: string;
    at: string;
    via: string;
    version: string;
    fetcher: Fetcher;
    keys: KeyResolver;
    signal?: AbortSignal;
    concurrency: number;
    active: () => boolean;
    read: <T>(op: () => Promise<T | null>) => Promise<T | null>;
    work?: () => boolean;
    canReadAll?: (count: number, reservedRequests?: number) => boolean;
    exemptPrevAuthLimits?: boolean;
  },
): Promise<BoundaryEvents | null> {
  opts.signal?.throwIfAborted();
  const pack = new Map<string, Pdu>();
  const unresolved = new Set(unknown),
    absent = new Set<string>(),
    invalid = new Set<string>();
  const result = (): BoundaryEvents => ({
    events: new Map(
      unknown.filter((id) => pack.has(id)).map((id) => [id, pack.get(id)!]),
    ),
    unresolved,
    absent,
    invalid,
  });
  if (unknown.length === 0) return result();
  const wanted = new Set(unknown);
  const verification = {
    roomId: opts.roomId,
    signal: opts.signal,
    exemptPrevAuthLimits: opts.exemptPrevAuthLimits === true,
  };
  // Use recomputed IDs even when a response has an event_id annotation. Held,
  // duplicate and unrequested events cannot consume signature work or enter the
  // evidence pack. A failed candidate never prevents a later valid copy.
  const admit = async (raw: Pdu, expected?: string): Promise<void> => {
    if (!opts.active()) return;
    let candidate = expected;
    try {
      const id = (await identify(raw, opts.version, verification)).eventId;
      if (expected !== undefined && id !== expected) {
        unresolved.delete(expected);
        invalid.add(expected);
        return;
      }
      if (!wanted.has(id) || pack.has(id)) return;
      candidate = id;
      if (opts.work !== undefined && !opts.work()) return;
      const verified = await verify(raw, opts.version, opts.keys, verification);
      pack.set(id, verified.pdu);
      unresolved.delete(id);
      absent.delete(id);
      invalid.delete(id);
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (upstreamCategory(error, opts.signal) === 'cancellation') throw error;
      if (!recoverableUpstream(error, opts.signal)) throw error;
      if (
        candidate !== undefined &&
        !(error instanceof EventSignatureError &&
          error.outcome === 'key-unavailable') &&
        ['validation', 'protocol'].includes(
          upstreamCategory(error, opts.signal),
        )
      ) {
        unresolved.delete(candidate);
        invalid.add(candidate);
      } else if (candidate !== undefined) {
        invalid.delete(candidate);
        unresolved.add(candidate);
      }
    }
  };
  // Do not spend the last feasible individual read on a speculative bulk read.
  // If individual recovery cannot fit at all, bulk can still complete it.
  const bulkFits = opts.canReadAll === undefined ||
    !opts.canReadAll(unknown.length) || opts.canReadAll(unknown.length, 1);
  if (unknown.length * 10 >= wantedCount && bulkFits && opts.active()) {
    const snapshot = await opts.read(() =>
      opts.fetcher.state(opts.roomId, opts.at, opts.via, opts.signal)
    );
    opts.signal?.throwIfAborted();
    if (snapshot !== null) {
      // Each wanted ID can occur in state and auth. Bound raw identification
      // independently from admission work; excess input falls back to /event.
      let scanned = 0;
      bulk: for (const events of [snapshot.authChain, snapshot.state]) {
        for (const raw of events) {
          if (!opts.active()) return null;
          if (scanned++ >= 2 * wantedCount) break bulk;
          await admit(raw);
        }
      }
    }
  }
  const remaining = unknown.filter((id) => !pack.has(id));
  // An impossible boundary must not consume the allowance needed by a later
  // independent boundary. Bulk may have made this set small enough to fit.
  if (opts.canReadAll !== undefined && !opts.canReadAll(remaining.length)) {
    return null;
  }
  for (let start = 0; start < remaining.length; start += opts.concurrency) {
    opts.signal?.throwIfAborted();
    if (!opts.active()) return null;
    const wave = remaining.slice(start, start + opts.concurrency);
    await settleAll(wave.map(async (id) => {
      const raw = await opts.read(() =>
        opts.fetcher.eventResult(id, opts.via, opts.roomId, opts.signal)
      );
      opts.signal?.throwIfAborted();
      if (raw?.kind === 'found') await admit(raw.pdu, id);
      else if (raw?.kind === 'absent' || raw?.kind === 'invalid') {
        unresolved.delete(id);
        (raw.kind === 'absent' ? absent : invalid).add(id);
      } else {
        // A transient final read cannot prove a prior invalid bulk copy was
        // the peer's only copy (for example while its key is unavailable).
        invalid.delete(id);
        unresolved.add(id);
      }
    }));
  }
  return opts.active() ? result() : null;
}

// Shared imported-boundary assembly for live gap tips and history page edges.
// Returns a nonempty state map only when every advertised state ID resolves to
// a verified or retained state event; empty state_ids, missing bytes or any
// non-state member supply no usable imported boundary.
export async function assembleImportedBoundary(
  stateIds: readonly string[],
  pack: ReadonlyMap<string, Pdu>,
  readRetained: (id: string) => Promise<Pdu | null>,
  signal?: AbortSignal,
): Promise<StateMap | null> {
  signal?.throwIfAborted();
  if (stateIds.length === 0) return null;
  const boundary: StateMap = new Map();
  for (const id of stateIds) {
    signal?.throwIfAborted();
    const pdu = pack.get(id) ?? await readRetained(id);
    if (pdu === null || pdu.state_key === undefined) return null;
    boundary.set(String(pdu.type) + '\0' + String(pdu.state_key), id);
  }
  return boundary.size > 0 ? boundary : null;
}
