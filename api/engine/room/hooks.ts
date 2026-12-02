// api/engine/room/hooks.ts — the server stage's wiring points (4b). The
// server file is DERIVED from the room files: the room core must not
// depend on it, so the projection and the registry arrive as injected
// hooks (the room deps pattern) and the room write entry points run them
// after their commits. With no hooks installed (engine tests, a store
// without the server schema) the writes stand alone — a later startup
// roll-forward catches up.
import type { Store } from '#engine/store/index.ts';
import type { Conn } from '#engine/store/db.ts';
import type { CompletionCut, CompletionTarget } from './completion.ts';
import type { Room } from './index.ts';
import type { CommitCheck } from '#engine/store/commit.ts';
import type { Pdu } from '#engine/pdu.ts';

type EventAuthority = (
  pdu: Pdu,
  roomVersion: () => Promise<string>,
) => Promise<void>;
const eventAuthorities = new WeakMap<Store, EventAuthority>();

export function setEventAuthority(store: Store, check: EventAuthority) {
  eventAuthorities.set(store, check);
}

export function eventAuthority(store: Store) {
  return eventAuthorities.get(store);
}

export type RoomHooks = {
  project: (store: Store, roomId: string) => Promise<void>;
  register: (store: Store, roomId: string) => Promise<unknown>;
  enroll?: (
    store: Store,
    self: string,
    target: CompletionCut | CompletionTarget,
  ) => void;
  complete?: (
    store: Store,
    self: string,
    target: CompletionCut | CompletionTarget,
    signal?: AbortSignal,
  ) => Promise<void>;
  completeExact?: RoomHooks['complete'];
};

let hooks: RoomHooks | null = null;
// Visibility-restoring membership transitions (self join or a local invite)
// retain the same exact remove-wins forget context before room publication.
export type LocalJoinObservation = Record<string, unknown>;
const joinObservations = new WeakMap<
  Store,
  (roomId: string, userId: string) => Promise<LocalJoinObservation>
>();
export function setJoinObservation(
  store: Store,
  prepare: (roomId: string, userId: string) => Promise<LocalJoinObservation>,
) {
  joinObservations.set(store, prepare);
}
export async function prepareJoinObservation(
  store: Store,
  roomId: string,
  userId: string,
) {
  return await joinObservations.get(store)?.(roomId, userId);
}
const joinAdmissions = new WeakMap<
  Store,
  (roomId: string, userId: string, eventId?: string) => Promise<void>
>();

export type MembershipAdmission = {
  check?(conn: Conn): Promise<void>;
  checkCurrent: CommitCheck;
};
const membershipAdmissions = new WeakMap<
  Store,
  (
    roomId: string,
    userId: string,
    allowAbsent: boolean,
  ) => Promise<MembershipAdmission>
>();

// Preparation may read the composition's authority files. A room transaction
// receives only its synchronous fence, never a server/tenant lookup callback.
export function setMembershipAdmission(
  store: Store,
  admission: (
    roomId: string,
    userId: string,
    allowAbsent: boolean,
  ) => Promise<MembershipAdmission>,
): void {
  membershipAdmissions.set(store, admission);
}

export async function prepareMembershipAdmission(
  store: Store,
  roomId: string,
  userId: string,
  allowAbsent = false,
): Promise<MembershipAdmission | undefined> {
  return await membershipAdmissions.get(store)?.(roomId, userId, allowAbsent);
}

export async function withMembershipFence<T>(
  admission: MembershipAdmission | undefined,
  transaction: { admit(check: CommitCheck): void },
  operation: () => Promise<T>,
): Promise<T> {
  if (admission) transaction.admit(admission.checkCurrent);
  return await operation();
}

export type RestrictedKnowledge = 'complete' | 'partial' | 'unavailable';
export type PreparedRestrictedKnowledge = {
  knowledge: RestrictedKnowledge;
  checkCurrent?: CommitCheck;
  // Only for a concrete pending cut. Reject if it cannot be delivered.
  waitForReady?: (signal: AbortSignal) => Promise<void>;
};
const restrictedViews = new WeakMap<
  Store,
  (roomId: string) => Promise<RestrictedKnowledge | PreparedRestrictedKnowledge>
>();

// The composition owner knows whether this store covers the whole logical
// server. Room admission never reaches into an app or a replica coordinator.
export function setRestrictedKnowledge(
  store: Store,
  view: (
    roomId: string,
  ) => Promise<RestrictedKnowledge | PreparedRestrictedKnowledge>,
): void {
  restrictedViews.set(store, view);
}

export async function restrictedKnowledge(
  store: Store,
  roomId: string,
): Promise<RestrictedKnowledge> {
  return (await prepareRestrictedKnowledge(store, roomId)).knowledge;
}

// Discovery projects the knowledge label; a vouching write may also carry the
// prepared allowed-scope authority into its own native commit boundary.
export async function prepareRestrictedKnowledge(
  store: Store,
  roomId: string,
): Promise<PreparedRestrictedKnowledge> {
  const value = await restrictedViews.get(store)?.(roomId) ?? 'complete';
  return typeof value === 'string' ? { knowledge: value } : value;
}

export function setJoinAdmission(
  store: Store,
  admission: (
    roomId: string,
    userId: string,
    eventId?: string,
  ) => Promise<void>,
): void {
  joinAdmissions.set(store, admission);
}

// Called with the room authoring lock held, before opening its transaction.
export async function admitLocalJoin(
  store: Store,
  roomId: string,
  userId: string,
  eventId?: string,
): Promise<void> {
  await joinAdmissions.get(store)?.(roomId, userId, eventId);
}

export function setRoomHooks(next: RoomHooks | null): RoomHooks | null {
  const previous = hooks;
  hooks = next;
  return previous;
}

export function requireCompletionOwner(): void {
  if (hooks?.enroll === undefined) {
    throw new Error('E_COMPLETION_OWNER_MISSING');
  }
}

export function enrollCompletion(
  room: Room,
  self: string,
  target: CompletionCut | CompletionTarget,
): boolean {
  if (hooks?.enroll === undefined) return false;
  hooks.enroll(room.store, self, target);
  return true;
}

// Durable acceptance without waiting: the committed head is already the
// recoverable obligation; enrolling starts this process's owner on it.
export async function enrollRoomWrite(
  room: Room,
  self: string,
): Promise<boolean> {
  if (hooks?.enroll === undefined) return false;
  const target = await room.tx((tx) => tx.completion.capture());
  return enrollCompletion(room, self, target);
}

export function completeRoomWrite(
  room: Room,
  self: string,
  signal?: AbortSignal,
): Promise<CompletionCut> | undefined {
  const complete = hooks?.complete;
  if (complete === undefined) return undefined;
  return room.tx((tx) => tx.completion.capture()).then(
    async function completeCurrentRoomCut(target) {
      // Ordinary arrivals include the dependent work their arrival grounds.
      enrollCompletion(room, self, target);
      await complete(room.store, self, target, signal);
      return target;
    },
  );
}

export function completeCapturedRoomCut(
  room: Room,
  self: string,
  target: CompletionCut,
  signal?: AbortSignal,
): Promise<void> | undefined {
  const complete = hooks?.completeExact ?? hooks?.complete;
  if (complete === undefined) return undefined;
  // Enroll the durable obligation even when the caller aborts its own wait.
  enrollCompletion(room, self, target);
  return complete(room.store, self, target, signal);
}

// After a successful room write: project. A projection failure is logged
// and left to the next call/startup — the room write already succeeded
// (plan §2 row 5).
export async function projectAfterWrite(
  store: Store,
  roomId: string,
): Promise<void> {
  if (hooks === null) return;
  try {
    await hooks.project(store, roomId);
  } catch (error) {
    console.error(`projection failed for ${roomId}:`, error);
  }
}

// On room creation (after the room file exists — room-first): register.
// A registration failure is logged the same way — the startup discovery
// covers the window.
export async function registerCreatedRoom(
  store: Store,
  roomId: string,
): Promise<void> {
  if (hooks === null) return;
  try {
    await hooks.register(store, roomId);
  } catch (error) {
    console.error(`room registration failed for ${roomId}:`, error);
  }
}
