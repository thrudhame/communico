// Home process observations belong to one server and one worker lifetime.
// Durable pairing authority and journal evidence are read separately.
import type { Database } from '#engine/store/db.ts';
import { config } from '#engine/config.ts';
import { configState } from '#engine/config-reload.ts';
import type { Hello } from './client.ts';
import { homeFleetRegistry } from './pairing.ts';
import { pendingJournalRecords } from './progress.ts';
import type { PeerRoster, PeerRosterEntry } from './protocol.ts';
import { linkDeadlineMs } from './transport.ts';

type Binding = Pick<PeerRosterEntry, 'node' | 'pairing' | 'incarnation'>;
type Contact = {
  binding: Binding;
  ready: boolean;
  lastContact: number | null;
  observation?: Hello['observation'];
};
const fleets = new WeakMap<Database, Map<string, Contact>>();

function sameBinding(a: Binding, b: Binding) {
  return a.node === b.node && a.pairing === b.pairing &&
    a.incarnation === b.incarnation;
}

export function registerFacadeWorker(
  db: Database,
  binding: Binding,
  changed?: () => void,
  now = Date.now,
) {
  const fleet = fleets.get(db) ?? new Map<string, Contact>();
  fleets.set(db, fleet);
  const contact: Contact = { binding, ready: false, lastContact: null };
  fleet.set(binding.pairing, contact);
  changed?.();
  return {
    observe(ready: boolean, hello?: Hello) {
      if (
        fleet.get(binding.pairing) !== contact || hello?.observation === null
      ) {
        return;
      }
      const previous = contact.observation;
      const transition = contact.ready !== ready;
      contact.ready = ready;
      if (hello) {
        contact.lastContact = now();
        contact.observation = hello.observation;
      }
      // Heartbeats refresh dates, space and backlog. Wake Admin immediately
      // for connectivity, peer topology and changed reporting capabilities.
      const next = contact.observation;
      if (
        transition || previous?.version !== next?.version ||
        !!previous?.disk !== !!next?.disk ||
        JSON.stringify(previous?.peers) !== JSON.stringify(next?.peers)
      ) changed?.();
    },
    close() {
      if (fleet.get(binding.pairing) !== contact) return;
      fleet.delete(binding.pairing);
      changed?.();
    },
  };
}

/** Recheck the reporting and target identities at the Admin registry cut.
 * A name can be reused; a report cannot follow it to the new pairing. */
export function facadeObservation(
  db: Database,
  binding: Binding,
  roster: PeerRoster,
  asOf: number,
  freshForMs: number,
) {
  const held = fleets.get(db)?.get(binding.pairing);
  const contact = held && sameBinding(binding, held.binding) &&
      roster.peers.some((entry) => sameBinding(binding, entry))
    ? held
    : undefined;
  const lastContact = contact?.lastContact ?? null;
  const stale = lastContact !== null &&
    (asOf < lastContact || asOf - lastContact >= freshForMs);
  const state = lastContact === null
    ? 'unknown'
    : !contact?.ready
    ? 'lost'
    : stale
    ? 'unknown'
    : 'connected';
  const sample = contact?.observation;
  const disk = sample?.disk;
  const peers = sample?.rosterRevision === roster.revision
    ? sample.peers?.filter((target) =>
      target.rosterRevision === roster.revision &&
      roster.peers.some((entry) => sameBinding(target, entry))
    ).map(({ node, connected, rosterRevision }) => ({
      node,
      connected,
      rosterRevision,
    }))
    : undefined;
  return {
    link: { state, lastContact, stale },
    version: sample?.version ?? null,
    disk: disk && lastContact !== null && disk.ageMs <= lastContact
      ? {
        availableBytes: disk.availableBytes,
        totalBytes: disk.totalBytes,
        observed: lastContact - disk.ageMs,
      }
      : null,
    ...(peers && { peers, observed: lastContact }),
  };
}

/** The active registry and both journal directions must be one server cut.
 * Never mix observations from different points in an async scan of the rows. */
export async function homeFleetStatus(db: Database, server: string) {
  const { pairings, roster, progress } = await db.tx(async (conn) => {
    const { pairings, roster } = await homeFleetRegistry(db, conn, server);
    const progress = new Map<
      string,
      Awaited<ReturnType<typeof pendingJournalRecords>>
    >();
    for (const peer of roster?.peers ?? []) {
      progress.set(peer.pairing, await pendingJournalRecords(conn, peer));
    }
    return { pairings, roster, progress };
  }, { readOnly: true });
  const asOf = Date.now();
  const freshForMs = config().facade.pollseconds * 1000 + linkDeadlineMs();
  const restartRequired = configState().pendingRestart.some((key) =>
    key.startsWith('facade.')
  );
  return pairings.map((pair) => {
    const row = { ...pair, asOf };
    if (pair.state === 'revoked') return row;
    if (pair.state !== 'paired') return { ...row, restartRequired };
    const binding = roster?.peers.find((peer) =>
      peer.node === pair.node && peer.pairing === pair.id
    );
    if (!roster || !binding) return row;
    return {
      ...row,
      incarnation: binding.incarnation,
      freshForMs,
      ...facadeObservation(db, binding, roster, asOf, freshForMs),
      pending: progress.get(pair.id),
    };
  });
}
