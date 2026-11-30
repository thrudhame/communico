// Current cross-room eligibility belongs to the local decision to vouch,
// never DAG auth. Reads are captured outside the target write and their
// immutable (stay,group) revisions revalidated before its locked transaction.
// A qualifying read is the authorization linearization point: leaving the
// allowed room later does not retroactively invalidate an authorized join.
// No nested room transactions, network calls, or arbitrary multi-room locks.
import { domainOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import { inviteCapableUsers } from '#engine/rulebook/auth-rules.ts';
import {
  loadRulebookStore,
  resolvePrevs,
  roomVersionOf,
  stateBefore,
} from './build.ts';
import { openRoom, type Room, type RoomTx } from './index.ts';
import { withRoomLock } from './lock.ts';
import {
  type PreparedRestrictedKnowledge,
  prepareRestrictedKnowledge,
} from './hooks.ts';

async function current(tx: RoomTx) {
  const stay = await tx.segments.openStay();
  const group = stay === null ? null : await tx.state.current(stay.id);
  return { stay, group };
}

async function target(
  tx: RoomTx,
  user: string,
  needAuthorizers = false,
  allowAbsent = false,
) {
  const { stay, group } = await current(tx);
  if (stay === null || group === null) {
    if (allowAbsent) return null;
    throw new MatrixError(404, 'M_NOT_FOUND', 'not resident');
  }
  const version = await roomVersionOf(tx, stay.id);
  const rulebook = getRulebook(version);
  const content = async (type: string, key = '') => {
    const id = await tx.state.groupKey(group, type, key);
    const event = id === null ? null : await tx.events.get(id);
    return event === null ? undefined : JSON.parse(event.pdu).content;
  };
  const previous = (await content('m.room.member', user))?.membership;
  if (previous === 'ban') {
    throw new MatrixError(403, 'M_FORBIDDEN', 'user is banned');
  }
  const rules = await content('m.room.join_rules');
  const restricted =
    (rules?.join_rule === 'restricted' && rulebook.spec.restrictedJoinRule) ||
    (rules?.join_rule === 'knock_restricted' &&
      rulebook.spec.knockRestrictedJoinRule);
  const required = restricted && previous !== 'join' && previous !== 'invite';
  const rooms: string[] = [];
  let unknown = false;
  if (required && Array.isArray(rules?.allow)) {
    for (const entry of rules.allow) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        continue;
      }
      if (entry.type !== 'm.room_membership') {
        unknown = true;
        continue;
      }
      if (typeof entry.room_id === 'string' && entry.room_id.startsWith('!')) {
        rooms.push(entry.room_id);
      }
    }
  }
  let authorizers: string[] = [];
  if (required || needAuthorizers) {
    const state = await tx.state.groupMap(group);
    const store = await loadRulebookStore(tx, [...state.values()]);
    authorizers = inviteCapableUsers(state, store, rulebook.spec);
  }
  return {
    group,
    stay: stay.id,
    required,
    rooms: [...new Set(rooms)],
    unknown,
    authorizers,
  };
}

type Witness = { stay: number; group: number };
type Evidence =
  | {
    kind: 'joined';
    id: string;
    witness: Witness;
    scope: PreparedRestrictedKnowledge;
  }
  | { kind: 'not-joined' }
  | { kind: 'unknown'; wait?: PreparedRestrictedKnowledge['waitForReady'] };

async function allowedEvidence(
  store: Room['store'],
  id: string,
  user: string,
  local: boolean,
): Promise<Evidence> {
  const scope = await prepareRestrictedKnowledge(store, id);
  if (scope.knowledge === 'unavailable') {
    return { kind: 'unknown', wait: scope.waitForReady };
  }
  let room;
  try {
    room = await openRoom(store, id);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return {
      kind: scope.knowledge === 'complete' && local ? 'not-joined' : 'unknown',
    };
  }
  return await room.tx(async (tx) => {
    const { stay, group } = await current(tx);
    if (stay === null || group === null) {
      return {
        kind: scope.knowledge === 'complete' && local && stay === null
          ? 'not-joined'
          : 'unknown',
      };
    }
    const eventId = await tx.state.groupKey(group, 'm.room.member', user);
    const row = eventId === null ? null : await tx.events.get(eventId);
    if (row !== null && JSON.parse(row.pdu).content?.membership === 'join') {
      return { kind: 'joined', id, witness: { stay: stay.id, group }, scope };
    }
    // An open stay does not make a partial room view authoritative. In
    // particular a remote membership may have reached another resident first.
    return {
      kind: scope.knowledge === 'complete' && (eventId === null || row !== null)
        ? 'not-joined'
        : 'unknown',
    };
  });
}

/** Read-only discovery eligibility shares the authoritative allowed-room
 * membership witness, without vouching, creating a stay or authoring a join. */
export async function joinedAllowedRoom(
  store: Room['store'],
  user: string,
  roomIds: readonly string[],
): Promise<boolean> {
  for (const id of roomIds) {
    if ((await allowedEvidence(store, id, user, false)).kind === 'joined') {
      return true;
    }
  }
  return false;
}

const changed = Symbol('restricted snapshot changed');
const waitForEvidence = Symbol('restricted evidence pending');

// Try all known cuts, but never make a good witness wait for an alternative.
// A request owns these subscriptions, not the room authoring lane.
async function awaitEvidence(
  pending: NonNullable<PreparedRestrictedKnowledge['waitForReady']>[],
  request: AbortSignal,
): Promise<boolean> {
  const cancel = new AbortController();
  const signal = AbortSignal.any([request, cancel.signal]);
  const exhausted = Symbol('restricted evidence exhausted');
  try {
    const result = await Promise.any(pending.map(async (wait) => {
      try {
        await wait(signal);
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof MatrixError &&
            (error.status === 404 || error.status === 503))
        ) throw error;
        // Do not turn an unexpected local failure into a federation refusal.
        return { error };
      }
      return null;
    })).catch((): typeof exhausted => exhausted);
    request.throwIfAborted();
    if (result === exhausted) return false;
    if (result !== null) throw result.error;
    return true;
  } finally {
    cancel.abort();
  }
}

export async function withRestrictedAdmission<T>(
  room: Room,
  user: string,
  self: string,
  operation: (tx: RoomTx, authorizer: string | null) => T | Promise<T>,
  nominated?: string,
  before?: (resident: boolean) => Promise<void>,
  absent?: (tx: RoomTx) => T | Promise<T>,
  options?: {
    signal?: AbortSignal;
    check?: (tx: RoomTx) => Promise<void>;
    // A caller-authenticated, exact receipt bypasses new-work admission.
    replay?: (tx: RoomTx) => Promise<NonNullable<T> | null>;
  },
): Promise<T> {
  const signal = options?.signal;
  for (let attempt = 0; attempt < 3;) {
    signal?.throwIfAborted();
    const captured = await room.tx(async (tx) => {
      const retained = await options?.replay?.(tx) ?? null;
      if (retained !== null) return { retained };
      return await target(
        tx,
        user,
        nominated !== undefined,
        absent !== undefined,
      );
    });
    if (captured !== null && 'retained' in captured) return captured.retained;
    let proof: Extract<Evidence, { kind: 'joined' }> | null = null;
    let unknown = captured?.unknown ?? false;
    const pending: NonNullable<PreparedRestrictedKnowledge['waitForReady']>[] =
      [];
    if (captured?.required) {
      for (const id of captured.rooms) {
        const evidence = await allowedEvidence(
          room.store,
          id,
          user,
          domainOf(user) === self,
        );
        if (evidence.kind === 'joined') {
          proof = evidence;
          break;
        }
        if (evidence.kind === 'unknown') {
          unknown = true;
          if (evidence.wait) pending.push(evidence.wait);
        }
      }
    }
    const result = await withRoomLock(room.id, async () => {
      let allowedScope: PreparedRestrictedKnowledge | undefined;
      if (before) {
        const check = await room.tx(async (tx) => {
          const retained = await options?.replay?.(tx) ?? null;
          return retained !== null ? { retained } : await current(tx);
        });
        if ('retained' in check) return check.retained;
        const { stay, group } = check;
        await before(stay !== null && group !== null);
      }
      if (proof !== null) {
        const now = await allowedEvidence(
          room.store,
          proof.id,
          user,
          domainOf(user) === self,
        );
        if (
          now.kind !== 'joined' || now.witness.stay !== proof.witness.stay ||
          now.witness.group !== proof.witness.group
        ) return changed;
        allowedScope = now.scope;
      }
      return await room.tx(async (tx) => {
        const retained = await options?.replay?.(tx) ?? null;
        if (retained !== null) return retained;
        await options?.check?.(tx);
        const now = await target(
          tx,
          user,
          nominated !== undefined,
          absent !== undefined,
        );
        // Residency can change while cross-room evidence is captured. Only
        // this locked decision may select the archived path or publish a join.
        if (now === null) return await absent!(tx);
        if (captured === null) return changed;
        if (now.group !== captured.group || now.stay !== captured.stay) {
          return changed;
        }
        let authorizer: string | null = null;
        if (now.required) {
          if (proof === null) {
            if (signal && pending.length > 0) return waitForEvidence;
            throw new MatrixError(
              unknown ? 400 : 403,
              unknown ? 'M_UNABLE_TO_AUTHORISE_JOIN' : 'M_FORBIDDEN',
              'restricted join eligibility not established',
            );
          }
          // Scope/control retirement is not an ordinary later DAG departure.
          // Carry its prepared authority to the target's actual native commit,
          // without reading another authority file inside this transaction.
          if (allowedScope?.checkCurrent) tx.admit(allowedScope.checkCurrent);
          let candidates = now.authorizers.filter((u) => domainOf(u) === self);
          if (nominated === undefined) {
            // Both local joins and federation templates author from the selected
            // parents. Vouching still needs current eligibility, but a candidate
            // absent or underpowered in those parents cannot authorize that PDU.
            // Inbound nominees retain their actual-PDU DAG check in ingest.
            const rulebook = getRulebook(await roomVersionOf(tx, now.stay));
            const parents = await resolvePrevs(
              tx,
              await tx.extremities.parents(now.stay),
            );
            const state = await stateBefore(tx, parents.afterGroups, rulebook);
            const store = await loadRulebookStore(tx, [...state.values()]);
            const eligible = new Set(
              inviteCapableUsers(state, store, rulebook.spec),
            );
            candidates = candidates.filter((user) => eligible.has(user));
          }
          authorizer = nominated === undefined
            ? candidates[0] ?? null
            : candidates.includes(nominated)
            ? nominated
            : null;
          if (authorizer === null) {
            throw new MatrixError(
              400,
              'M_UNABLE_TO_GRANT_JOIN',
              'no local invite-capable authorizer',
            );
          }
        } else if (
          nominated !== undefined &&
          (!now.authorizers.includes(nominated) || domainOf(nominated) !== self)
        ) {
          throw new MatrixError(403, 'M_FORBIDDEN', 'invalid authorizer');
        }
        return await operation(tx, authorizer);
      });
    });
    if (result === changed) {
      attempt++;
      continue;
    }
    if (result === waitForEvidence) {
      if (await awaitEvidence(pending, signal!)) continue;
      throw new MatrixError(
        400,
        'M_UNABLE_TO_AUTHORISE_JOIN',
        'restricted join evidence unavailable',
      );
    }
    return result;
  }
  throw new MatrixError(
    400,
    'M_UNABLE_TO_AUTHORISE_JOIN',
    'restricted state changed during authorization',
  );
}

export async function restrictedResidents(
  room: Room,
  user: string,
): Promise<string[]> {
  return await room.tx(async (tx) => {
    if (await tx.segments.openStay() === null) return [];
    const snapshot = await target(tx, user, true);
    return [...new Set(snapshot!.authorizers.map(domainOf))];
  });
}
