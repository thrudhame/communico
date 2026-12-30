import { config, serverName } from '#engine/config.ts';
import { abortable } from '#engine/net/abort.ts';
import type { Database } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { pairingStatus } from './pairing.ts';
import { replicationProgress } from './progress.ts';

type ReplicaStream = {
  peer: string;
  direction: string;
  scope: string;
  ready: boolean;
  applied: { sequence: number };
};

export function isRoomReplicatedForNodes(
  { streams }: { streams: readonly ReplicaStream[] },
  nodes: readonly string[],
  roomId: string,
): boolean {
  const roomScope = 'room:' + roomId;
  return nodes.every((peer) =>
    ['directory', roomScope].every((scope) =>
      streams.some((stream) =>
        stream.peer === peer && stream.direction === 'out' &&
        stream.scope === scope && stream.ready && stream.applied.sequence > 0
      )
    )
  );
}

/** With several facades, only peers with a ready outbound stream participate
 * in this readiness cut. If none is ready yet, retain the original all-peer
 * fallback so initial enrollment cannot make a disconnected fleet look ready. */
export function isRoomReplicatedForAnyReadyNode(
  { streams }: { streams: readonly ReplicaStream[] },
  nodes: readonly string[],
  roomId: string,
): boolean {
  const active = nodes.filter((peer) =>
    streams.some((stream) =>
      stream.peer === peer && stream.direction === 'out' && stream.ready
    )
  );
  return isRoomReplicatedForNodes(
    { streams },
    active.length ? active : nodes,
    roomId,
  );
}

/** Give a newly created room time to reach the Facade before the peer can
 * ask it to make_join. A disconnected Facade doesn't block invite delivery. */
export async function waitForRoomReplicaReady(
  store: Store,
  server: Database,
  roomId: string,
  { timeoutMs = 5000, pollMs = 100, signal }: {
    timeoutMs?: number;
    pollMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<boolean> {
  const settings = config();
  if (settings.server.role !== 'home' || !settings.facade.nodes.length) {
    return true;
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const pairings = await abortable(deadline, () => pairingStatus(server));
    const paired = new Map(
      pairings.filter((pair) =>
        pair.state === 'paired' && settings.facade.nodes.includes(pair.node)
      ).map((pair) => [pair.node, pair.id]),
    );
    if (!paired.size) return true;

    const nodes = [...paired.keys()];
    const scopes = ['directory', 'room:' + roomId];
    const self = serverName();
    while (true) {
      const progress = await abortable(
        deadline,
        () => replicationProgress(store, self, 'home', scopes),
      );
      // A previous enrollment under the same node ID can retain ACKs.
      const streams = progress.streams.filter((stream) =>
        stream.source === 'home' &&
        paired.get(stream.peer) === stream.incarnation
      );
      const replicated = nodes.length === 1
        ? isRoomReplicatedForNodes({ streams }, nodes, roomId)
        : isRoomReplicatedForAnyReadyNode({ streams }, nodes, roomId);
      if (replicated) return true;
      await delay(pollMs, undefined, { signal: deadline });
    }
  } catch (error) {
    if (deadline.aborted) return false;
    throw error;
  }
}
