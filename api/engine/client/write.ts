// C-S composition of the room core and tenant transaction receipts.
import { theApp } from '#engine/app.ts';
import { assertCanonicalNumbers, canonicalJson } from '#engine/canonical.ts';
import { serverName } from '#engine/config.ts';
import { inviteDependencies } from '#engine/federation/dependencies.ts';
import { inviteRemote } from '#engine/federation/invites.ts';
import { domainOf } from '#engine/federation/pdu.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import type { Room } from '#engine/room/index.ts';
import {
  createRoom as create,
  type CreateRoomOptions,
} from '#engine/room/create.ts';
import {
  acceptLocal,
  type IngestLocalResult,
  redactEvent as redact,
  sendLocal,
  type StateUpdate,
  updateLocalState,
} from '#engine/room/ingest.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import { ruleId } from '#engine/rulebook/rule-ids.ts';
import { membershipOf } from '#engine/server/read.ts';
import { lookupAlias, registerAlias } from '#engine/server/aliases.ts';
import { setVisibility } from '#engine/server/directory.ts';
import {
  deviceIdentity,
  replayTransaction,
  transactionPayload,
  transactionSubmission,
} from '#engine/tenant/txns.ts';
import { localpartOf } from '#engine/ids.ts';
import { getProfile } from '#engine/tenant/users.ts';
import type { RoomAuthor } from '#engine/tenant/roaming-room-admission.ts';
import { requireRoomForAdmission, stateAtSeq, versionOf } from './room.ts';

export type { CreateRoomOptions };

export function inviteDeps(author?: RoomAuthor) {
  const app = theApp();
  const deps = inviteDependencies(app);
  return author === undefined
    ? deps
    : { ...deps, signer: app.tenant.signer(author) };
}

export async function createRoom(opts: CreateRoomOptions, author?: RoomAuthor) {
  const app = theApp();
  // Alias uniqueness and directory publication belong to home. Refuse the
  // complete variant before lookup, signing or creating a room on a replica.
  if (
    app.replica && (opts.alias !== undefined || opts.visibility === 'public')
  ) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'room aliases and directory publication require home authority',
    );
  }
  const alias = opts.alias === undefined
    ? undefined
    : '#' + opts.alias + ':' + serverName();
  if (alias !== undefined && await lookupAlias(app.server, alias) !== null) {
    throw new MatrixError(409, 'M_ROOM_IN_USE', 'alias taken: ' + alias);
  }
  const creatorProfile = await getProfile(
    app.tenant,
    localpartOf(opts.creator),
  );
  const res = await create(app.store, {
    ...opts,
    creatorProfile: creatorProfile ?? {},
  }, app.tenant.signer(author));
  if (res.roomAlias !== undefined) {
    await registerAlias(app.server, res.roomAlias, res.roomId, opts.creator);
  }
  if (opts.visibility === 'public') {
    await setVisibility(app.server, res.roomId, 'public');
  }
  for (const u of opts.invite ?? []) {
    if (domainOf(u) !== serverName()) {
      await inviteRemote(res.roomId, opts.creator, u, undefined, {
        isDirect: opts.is_direct,
      }, inviteDeps(author));
    }
  }
  return res;
}

export async function sendEvent(
  roomId: string,
  userId: string,
  type: string,
  content: Record<string, unknown>,
  deviceId: string | null,
  txnId: string,
  deviceGeneration?: number,
  session?: string,
  stickyDurationMs?: number | null,
) {
  const app = theApp();
  const device = deviceId === null ? null : await deviceIdentity(
    app.tenant,
    localpartOf(userId),
    deviceId,
    deviceGeneration,
  );
  const endpoint = { kind: 'send', roomId, eventType: type } as const;
  const payload = transactionPayload(content);
  const replay = await replayTransaction(
    app.tenant,
    device,
    endpoint,
    txnId,
    payload,
  );
  if (replay !== null) return { event_id: replay };
  const room = await requireRoomForAdmission(roomId);
  const submission = transactionSubmission(
    app.tenant,
    device,
    endpoint,
    txnId,
    payload,
    session,
  );
  const event = {
    type,
    sender: userId,
    content,
    origin_server_ts: Date.now(),
    ...(stickyDurationMs == null
      ? {}
      : { msc4354_sticky: { duration_ms: stickyDurationMs } }),
  };
  const res = submission === undefined
    ? await sendLocal(room, event, app.tenant.signer())
    : await acceptLocal(room, event, app.tenant.signer(), submission);
  if (res.standing === 'rejected') {
    throw new MatrixError(
      403,
      'M_STATE_REJECT',
      `M_${
        res.reason === 'auth' ? 'AUTHCHAIN' : 'STATE'
      }_REJECT (rule ${res.rule})`,
    );
  }
  return { event_id: res.eventId };
}

export async function writeStateKey(
  roomId: string,
  userId: string,
  type: string,
  stateKey: string,
  content: Record<string, unknown>,
  author?: RoomAuthor,
  stickyDurationMs?: number | null,
) {
  const room = await stateWriteRoom(roomId, userId, type);
  assertCanonicalNumbers(content);
  const cur = (await stateAtSeq(roomId, null, undefined, 'admission')).find((
    r,
  ) => r.type === type && r.stateKey === stateKey);
  if (cur) {
    const row = await room.tx((tx) => tx.events.get(cur.eventId));
    const pdu = row === null ? null : JSON.parse(row.pdu) as Pdu;
    if (
      stickyDurationMs == null && pdu?.sender === userId &&
      canonicalJson(pdu.content ?? {}) === canonicalJson(content)
    ) return { event_id: cur.eventId };
  }
  const res = await sendLocal(room, {
    type,
    state_key: stateKey,
    sender: userId,
    content,
    origin_server_ts: Date.now(),
    ...(stickyDurationMs == null
      ? {}
      : { msc4354_sticky: { duration_ms: stickyDurationMs } }),
  }, theApp().tenant.signer(author));
  return await stateWriteResult(room, res);
}

export async function updateStateKey(
  roomId: string,
  userId: string,
  type: string,
  stateKey: string,
  update: StateUpdate,
  author?: RoomAuthor,
  stickyDurationMs?: number | null,
) {
  const room = await stateWriteRoom(roomId, userId, type);
  const res = await updateLocalState(
    room,
    userId,
    type,
    stateKey,
    update,
    theApp().tenant.signer(author),
    stickyDurationMs ?? null,
  );
  return res === null ? null : await stateWriteResult(room, res);
}

async function stateWriteRoom(roomId: string, userId: string, type: string) {
  const room = await requireRoomForAdmission(roomId);
  if (type === 'm.room.create') {
    throw new MatrixError(
      400,
      'M_INVALID_PARAM',
      'm.room.create cannot be sent after creation',
    );
  }
  if (
    (await membershipOf(theApp().server, roomId, userId, 'admission'))
      ?.membership !== 'join'
  ) {
    throw new MatrixError(403, 'M_FORBIDDEN', 'not joined to ' + roomId);
  }
  return room;
}

async function stateWriteResult(room: Room, res: IngestLocalResult) {
  if (res.standing === 'rejected') {
    const spec = getRulebook(await versionOf(room)).spec;
    const msg = `M_${
      res.reason === 'auth' ? 'AUTHCHAIN' : 'STATE'
    }_REJECT (rule ${res.rule})`;
    if (
      spec.creatorsHaveInfinitePower &&
      res.rule === ruleId(spec, 'pl.creator_in_users')
    ) {
      throw new MatrixError(400, 'M_INVALID_PARAM', msg);
    }
    throw new MatrixError(403, 'M_FORBIDDEN', msg);
  }
  return { event_id: res.eventId };
}

export async function redactEvent(
  roomId: string,
  userId: string,
  target: string,
  reason: string | undefined,
  deviceId: string | null,
  txnId: string,
  deviceGeneration?: number,
  session?: string,
) {
  const app = theApp();
  const device = deviceId === null ? null : await deviceIdentity(
    app.tenant,
    localpartOf(userId),
    deviceId,
    deviceGeneration,
  );
  const endpoint = { kind: 'redact', roomId, eventId: target } as const;
  const payload = transactionPayload(reason === undefined ? {} : { reason });
  const replay = await replayTransaction(
    app.tenant,
    device,
    endpoint,
    txnId,
    payload,
  );
  if (replay !== null) return { eventId: replay };
  const room = await requireRoomForAdmission(roomId);
  const res = await redact(
    room,
    userId,
    target,
    app.tenant.signer(),
    reason,
    transactionSubmission(
      app.tenant,
      device,
      endpoint,
      txnId,
      payload,
      session,
    ),
  );
  return res;
}
