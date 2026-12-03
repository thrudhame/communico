// One causal selection for exact device creations and their public values.
// A source sequence is an ordering witness only for legacy facts of that same
// author. New facts name the exact frontier observed in the owner transaction.
type DeviceFactDot = {
  id: string;
  node: string;
  incarnation: string;
  seq: number;
  predecessors?: string[];
};

export function mergeDeviceFacts<T extends DeviceFactDot>(facts: readonly T[]) {
  const unique = [...new Map(facts.map((fact) => [fact.id, fact])).values()];
  const legacy = new Map<string, T[]>();
  for (const fact of unique) {
    if (fact.predecessors !== undefined) continue;
    const author = JSON.stringify([fact.node, fact.incarnation]);
    const entries = legacy.get(author) ?? [];
    entries.push(fact);
    legacy.set(author, entries);
  }
  const parents = new Map<string, string[]>();
  for (const entries of legacy.values()) {
    entries.sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < entries.length; i++) {
      parents.set(entries[i].id, i ? [entries[i - 1].id] : []);
    }
  }
  for (const fact of unique) {
    if (fact.predecessors !== undefined) {
      parents.set(fact.id, fact.predecessors);
    }
  }
  const waiting = new Map<string, T[]>(), counts = new Map<string, number>();
  const ready: T[] = [];
  for (const fact of unique) {
    const predecessors = parents.get(fact.id)!;
    if (!predecessors.length) ready.push(fact);
    counts.set(fact.id, predecessors.length);
    for (const predecessor of predecessors) {
      const successors = waiting.get(predecessor) ?? [];
      successors.push(fact);
      waiting.set(predecessor, successors);
    }
  }
  const superseded = new Set<string>();
  for (let i = 0; i < ready.length; i++) {
    const fact = ready[i];
    for (const predecessor of parents.get(fact.id)!) {
      superseded.add(predecessor);
    }
    for (const successor of waiting.get(fact.id) ?? []) {
      const left = counts.get(successor.id)! - 1;
      counts.set(successor.id, left);
      if (!left) ready.push(successor);
    }
  }
  const frontier = ready.filter((fact) => !superseded.has(fact.id));
  const home = frontier.filter((fact) => fact.node === 'home');
  const winner = frontier.length === 1
    ? frontier[0]
    : home.length === 1
    ? home[0]
    : null;
  // Both the competing immutable facts and the evidence determining their
  // disposition remain in the owner log and can be reconsidered after replay.
  const conflicts = frontier.filter((fact) => fact !== winner).map((fact) => ({
    fact,
    reason: winner
      ? 'concurrent-home-wins' as const
      : 'concurrent-unresolved' as const,
  }));
  return { winner, frontier, conflicts, pending: ready.length < unique.length };
}

/** Only home can resolve a complete, unresolved creation frontier. A missing
 * dependency is not a competing creation and must not be resolved around. */
export function deviceCreationConflictPredecessors(
  node: string,
  merge: {
    winner: Pick<DeviceFactDot, 'id'> | null;
    frontier: readonly Pick<DeviceFactDot, 'id'>[];
    pending: boolean;
  },
): string[] | null {
  return node === 'home' && !merge.pending && !merge.winner &&
      merge.frontier.length > 1
    ? merge.frontier.map(({ id }) => id).sort()
    : null;
}

export function validDevicePredecessors(
  value: unknown,
  self: string,
): value is string[] {
  return Array.isArray(value) &&
    value.every((id, i) =>
      typeof id === 'string' && id.length > 0 && id !== self &&
      (i === 0 || value[i - 1] < id)
    );
}
