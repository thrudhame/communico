import { theApp } from '#engine/app.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { type memberFilters, stateFormat } from './state-request.ts';
import { readPositionFor, requireRoom, type StateRow } from './room.ts';
import { renderStateEvents } from './render.ts';
import type { RoomRead } from '#engine/room/index.ts';
import type { TenantRead } from '#engine/tenant/index.ts';
import {
  admitState,
  type StateAdmission,
  type StatePoint,
} from './state-admission.ts';
export { writeStateKey } from './write.ts';

export type StateView = {
  requireRoom(roomId: string): Promise<RoomRead>;
  tenant: TenantRead;
};

export function memberRows(
  rows: StateRow[],
  { membership, notMembership }: ReturnType<typeof memberFilters>,
) {
  return rows.filter((row) =>
    row.type === 'm.room.member' &&
    (membership === undefined || row.content.membership === membership) &&
    (notMembership === undefined || row.content.membership !== notMembership)
  );
}

export function joinedMemberProfiles(events: Record<string, unknown>[]) {
  const joined: Record<
    string,
    { display_name: string | null; avatar_url: string | null }
  > = {};
  for (const event of events) {
    const content = event.content as Record<string, unknown>;
    if (event.type === 'm.room.member' && content.membership === 'join') {
      joined[String(event.state_key)] = {
        display_name: typeof content.displayname === 'string'
          ? content.displayname
          : null,
        avatar_url: typeof content.avatar_url === 'string'
          ? content.avatar_url
          : null,
      };
    }
  }
  return { joined };
}

export async function clientEventsForRows(
  roomId: string,
  rows: StateRow[],
  userId?: string,
  options: {
    point?: StatePoint;
    ceiling?: number;
    allowInvited?: boolean;
    admission?: StateAdmission;
  } = {},
) {
  const room = await requireRoom(roomId);
  const admission = options.admission ??
    await admitState(room, { userId: userId ?? null, ...options });
  return await admittedClientEvents(
    room,
    rows,
    userId,
    theApp().tenant,
    admission,
  );
}

export async function admittedClientEvents(
  room: RoomRead,
  rows: StateRow[],
  userId: string | undefined,
  tenant: TenantRead,
  admission: StateAdmission,
) {
  return [...(await renderStateEvents(
    room,
    rows.map((row) => row.eventId),
    userId === undefined ? undefined : { userId, deviceId: null, tenant },
    { admission },
  )).values()];
}

export async function clientStateFor(roomId: string, userId: string) {
  const room = await requireRoom(roomId);
  const admission = await admitState(room, { userId });
  return await clientEventsForRows(roomId, admission.rows, userId, {
    admission,
  });
}

export async function readStateKey(
  roomId: string,
  userId: string,
  type: string,
  stateKey: string,
  format: string | null,
  view?: StateView,
): Promise<unknown> {
  const selectedFormat = stateFormat(format);
  const room = await (view?.requireRoom ?? requireRoom)(roomId);
  const server = await room.store.server();
  const at = await readPositionFor(userId, roomId, { room, server });
  const admission = await admitState(room, {
    userId,
    ...(at === null ? {} : { point: { seq: at } }),
  }, server);
  const row = admission.rows.find((r) =>
    r.type === type && r.stateKey === stateKey
  );
  if (!row) {
    throw new MatrixError(
      404,
      'M_NOT_FOUND',
      'state key not found: ' + type + '/' + stateKey,
    );
  }
  const event = (await renderStateEvents(
    room,
    [row.eventId],
    { userId, deviceId: null, tenant: view?.tenant ?? theApp().tenant },
    { admission },
  )).get(row.eventId);
  if (event === undefined) {
    throw new MatrixError(404, 'M_NOT_FOUND', 'state key not visible');
  }
  return selectedFormat === 'event' ? event : event?.content;
}

export async function validateCanonicalAliasContent(
  roomId: string,
  content: Record<string, unknown>,
) {
  const { validateCanonicalAliasContent: validate } = await import(
    '#engine/server/aliases.ts'
  );
  await validate(theApp().server, roomId, content);
}
