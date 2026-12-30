// A protocol coordinator over existing captured owners; no parallel room truth,
// inbox or notification model. Reads/rendering never hold a write transaction.
import { theApp } from '#engine/app.ts';
import { clientCompletion } from '#engine/client/completion.ts';
import { heldRoom } from '#engine/client/read.ts';
import { localpartOf } from '#engine/ids.ts';
import { acknowledgeOnRoomReset } from '#engine/client/sync-publication.ts';
import { publicationRead, slidingListSnapshot } from '#engine/server/read.ts';
import {
  type ReceiptRow,
  receiptRows,
  withPresenceSync,
} from '#engine/server/ephemeral.ts';
import {
  notificationSnapshot,
  syncNotificationCounts,
} from '#engine/server/notifications.ts';
import { captureAccountData } from '#engine/tenant/accountdata.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { captureTyping } from '#engine/typing.ts';
import { waitForSync } from '#engine/sync-wait.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  localSlidingReceipt,
  requireSlidingDomain,
  slidingDomain,
} from '#engine/client/positions.ts';
import type { SessionIngress } from '#engine/client/session-ingress.ts';
import type { Database } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { TenantRead } from '#engine/tenant/index.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import type { PositionLease } from '#engine/tenant/sliding-sync.ts';
import type { PortableTokenPayload } from '#engine/tenant/portable-tokens.ts';
import type { SlidingRoomRead } from './read.ts';
import { selectLists } from './lists.ts';
import { roomPayloads, type SentRoom } from './rooms.ts';
import { publishSlidingResponse } from './delivery.ts';
import { withSlidingConnection } from './lock.ts';
import {
  accountDataExtension,
  e2eeExtension,
  type E2eeExtensionState,
  extensionRooms,
  receiptCaptureSince,
  receiptsExtension,
  type RoomExtensionCuts,
  stickyEventsExtension,
  type StickyEventsState,
  type TypingCuts,
  typingExtension,
} from './extensions.ts';
import type { SlidingRequest } from './types.ts';

type Json = Record<string, unknown>;
type ConnectionState = {
  eventCut: number;
  deviceBaseline: number;
  selection: string;
  rooms: Record<string, SentRoom>;
  account?: { global: number; rooms: RoomExtensionCuts };
  receipts?: RoomExtensionCuts;
  typing?: TypingCuts;
  sticky?: StickyEventsState;
  e2ee?: E2eeExtensionState;
};

export type SlidingInput = {
  userId: string;
  deviceId: string | null;
  generation?: number;
  session?: string;
  portableToken?: PortableTokenPayload;
  request: SlidingRequest;
  signal?: AbortSignal;
};

export type LocalSlidingRead = SlidingRoomRead & {
  head: number;
  activity(room: string): number;
};

export type LocalSlidingView = {
  server: Pick<Database, 'query' | 'tx'>;
  tenant: TenantRead;
  store: Store;
  wakeServer: Pick<Database, 'path'>;
  domain: string;
  capture(): Promise<LocalSlidingRead>;
  begin(device: DeviceIdentity): Promise<PositionLease>;
  publish(
    device: DeviceIdentity,
    lease: PositionLease,
    state: Json,
  ): Promise<string>;
};

export async function slidingSync(
  input: SlidingInput,
  local?: LocalSlidingView,
  owner?: SessionIngress,
) {
  const app = local === undefined ? owner ?? theApp() : undefined;
  const view = local ?? app!;
  const request = input.request, signal = input.signal;
  const toDevice = request.extensions.to_device;
  const stickyEvents = request.extensions['org.matrix.msc4354.sticky_events'];
  if (input.deviceId === null) {
    throw new MatrixError(
      400,
      'M_INVALID_PARAM',
      'sliding sync requires a device',
    );
  }
  const localpart = localpartOf(input.userId);
  const device = await deviceIdentity(
    view.tenant,
    localpart,
    input.deviceId,
    input.generation,
  );
  const portable =
    app && toDevice?.enabled && toDevice.limit > 0 && toDevice.since !== null
      ? {
        kind: 'sliding' as const,
        connection: request.connId,
        token: toDevice.since,
      }
      : null;
  async function reset(error: unknown): Promise<never> {
    if (
      app && error instanceof MatrixError && error.errcode === 'M_UNKNOWN_POS'
    ) {
      await acknowledgeOnRoomReset(
        app,
        device,
        input.session,
        signal,
        portable,
        input.portableToken,
      );
    }
    throw error;
  }
  // Archive sync never validates or consumes a saved inbox cursor.
  const domain = local
    ? slidingDomain(local.domain, false, request.pos)
    : await requireSlidingDomain(view.server, request.pos).catch(reset);
  const liveInbox = app && toDevice?.enabled
    ? {
      ...toDevice,
      since: app.tenant.roamingInbox
        ? toDevice.since
        : await localSlidingReceipt(view.server, request.pos, toDevice.since),
    }
    : undefined;
  return await withSlidingConnection(
    view.tenant,
    device,
    request.connId,
    signal,
    async function runConnection() {
      const completion = app && await clientCompletion(app, device, signal);
      const { lease, privateStreams } = local === undefined
        ? await view.tenant.tx(
          async function beginLivePosition(tx) {
            const scope = await tx.syncDevice(device);
            const lease = await tx.slidingSync.begin(
              device,
              request.connId,
              request.pos,
            );
            return { lease, ...scope };
          },
          { signal },
        ).catch(reset)
        : { lease: await local.begin(device), privateStreams: false };
      const previous = lease.state as ConnectionState | null;
      async function deliver() {
        const captured = await waitForSync(
          local === undefined ? app! : {
            server: local.wakeServer,
            tenant: local.tenant,
            store: local.store,
          },
          {
            timeoutMs: request.timeoutMs,
            signal,
          },
          async function captureResponse() {
            signal?.throwIfAborted();
            const read = await local?.capture();
            const server = await view.server.tx(async (tx) => ({
              ...await slidingListSnapshot(tx, input.userId),
              notifications: await notificationSnapshot(tx, input.userId, 0),
            }));
            if (read !== undefined) {
              server.eventCut = read.head;
              for (const member of server.memberships) {
                if (member.membership === 'join' && !member.forgotten) {
                  const activity = read.activity(member.roomId);
                  if (activity > 0) {
                    server.activities.set(
                      member.roomId,
                      activity,
                    );
                  }
                }
              }
            }
            // List filters and account-data bodies share one tenant snapshot. Capture
            // eligible candidates once, then disclose only the extension's windows.
            const accountRequest = request.extensions.account_data;
            const captureRoomData = accountRequest?.enabled && (
              accountRequest.lists.some((name) =>
                name === '*'
                  ? Object.keys(request.lists).length > 0
                  : name in request.lists
              ) ||
              accountRequest.rooms.some((id) =>
                id === '*'
                  ? Object.keys(request.subscriptions).length > 0
                  : id in request.subscriptions
              )
            );
            const tenant = await view.tenant.tx(async (tx) => ({
              ...await tx.accountData.listSelection(localpart),
              account: request.extensions.account_data?.enabled
                ? await captureAccountData(
                  tx,
                  localpart,
                  view.tenant.serverName,
                  previous?.account?.global ?? null,
                  new Map(
                    (captureRoomData
                      ? [
                        ...new Set([
                          ...server.memberships.filter((m) => !m.forgotten).map(
                            (
                              m,
                            ) => m.roomId,
                          ),
                          ...server.prejoin.map((p) => String(p.room_id)),
                        ]),
                      ]
                      : []).map((
                        id,
                      ) => [id, previous?.account?.rooms[id] ?? -1]),
                  ),
                )
                : null,
              inbox: !!liveInbox && liveInbox.limit > 0 &&
                await tx.toDevice.pendingSyncInbox(
                  device,
                  portable,
                  async function pendingLocalInbox() {
                    return privateStreams && await tx.toDevice.pendingSliding(
                      device,
                      lease.connection,
                      liveInbox.since,
                      liveInbox.limit,
                    );
                  },
                ),
            }), { readOnly: true, signal });
            const selection = await selectLists(input.userId, request, {
              snapshot: { ...server, ...tenant, userId: input.userId },
              since: previous?.eventCut,
              previousRooms: new Set(Object.keys(previous?.rooms ?? {})),
              owner: app,
              read: read === undefined
                ? undefined
                : { ...read, tenant: view.tenant },
            });
            const joined = new Set(
              [...selection.rooms].filter(([, v]) =>
                v.candidate.membership === 'join'
              ).map(([id]) => id),
            );
            const scope = {
              lists: selection.listRooms,
              subscriptions: new Set(
                Object.keys(request.subscriptions).filter((id) =>
                  selection.rooms.has(id)
                ),
              ),
            };
            const ephemeralScope = {
              lists: new Map(
                [...scope.lists].map((
                  [name, ids],
                ) => [name, new Set([...ids].filter((id) => joined.has(id)))]),
              ),
              subscriptions: new Set(
                [...scope.subscriptions].filter((id) => joined.has(id)),
              ),
            };
            const receiptRooms = extensionRooms(
              request.extensions.receipts,
              ephemeralScope,
            );
            const typingRooms = extensionRooms(
              request.extensions.typing,
              ephemeralScope,
            );
            const typing = captureTyping(typingRooms);
            const receiptCut = server.counters.get('receipts') ?? 0;
            const notifications = new Map(
              [...joined].map((
                id,
              ) => [
                id,
                syncNotificationCounts(
                  server.notifications.rooms.get(id),
                  false,
                )
                  .unread_notifications,
              ]),
            );
            const payloads = await roomPayloads(
              {
                userId: input.userId,
                deviceId: input.deviceId,
                tenant: view.tenant,
              },
              selection,
              {
                eventCut: server.eventCut,
                domain,
                requestSince: previous?.eventCut ?? null,
                direct: tenant.direct,
                previous: previous?.rooms ?? {},
                notifications,
                read,
              },
              app,
            );
            const receipts = new Map<string, ReceiptRow[]>();
            if (receiptRooms.size) {
              await view.server.tx(async (tx) => {
                for (const id of receiptRooms) {
                  // Initial/expanded timelines need older marks. Quiet incremental
                  // captures read only rows newer than this room's delivered cut.
                  receipts.set(
                    id,
                    await receiptRows(
                      tx,
                      id,
                      receiptCaptureSince(
                        payloads.rooms[id],
                        previous?.receipts?.[id],
                      ),
                      input.userId,
                      receiptCut,
                    ),
                  );
                }
              });
            }
            const deviceCut = server.counters.get('devices') ?? 0;
            const state: ConnectionState = {
              ...previous,
              eventCut: server.eventCut,
              deviceBaseline: previous?.deviceBaseline ?? deviceCut,
              selection: JSON.stringify([
                selection.lists,
                request.lists,
                request.subscriptions,
                {
                  ...request.extensions,
                  to_device: toDevice &&
                    {
                      enabled: toDevice.enabled,
                      limit: toDevice.limit,
                    },
                  'org.matrix.msc4354.sticky_events': stickyEvents &&
                    {
                      enabled: stickyEvents.enabled,
                      limit: stickyEvents.limit,
                    },
                },
              ]),
              rooms: payloads.sent,
            };
            const extensions: Json = {};
            let relevant = previous === null || tenant.inbox ||
              state.selection !== previous.selection ||
              Object.keys(payloads.rooms).length > 0;
            if (tenant.account !== null) {
              const account = accountDataExtension(
                tenant.account,
                extensionRooms(request.extensions.account_data, scope),
                previous?.account?.rooms ?? {},
              );
              extensions.account_data = account.response;
              state.account = {
                global: tenant.account.seq,
                rooms: account.cuts,
              };
              relevant ||= account.relevant;
            }
            if (request.extensions.receipts?.enabled) {
              const receipt = receiptsExtension(
                input.userId,
                receiptRooms,
                receipts,
                receiptCut,
                previous?.receipts ?? {},
                payloads.rooms,
              );
              extensions.receipts = receipt.response;
              state.receipts = receipt.cuts;
              relevant ||= receipt.relevant;
            }
            if (request.extensions.typing?.enabled) {
              const result = typingExtension(
                typingRooms,
                typing,
                previous?.typing,
              );
              extensions.typing = result.response;
              state.typing = result.cuts;
              relevant ||= result.relevant;
            }
            if (stickyEvents?.enabled) {
              const sticky = await stickyEventsExtension({
                request: stickyEvents,
                previous: previous?.sticky,
                selected: selection.joinedRooms,
                timelines: payloads.rooms,
                viewer: {
                  userId: input.userId,
                  deviceId: input.deviceId,
                  tenant: view.tenant,
                },
                now: Date.now(),
                eventCut: server.eventCut,
                feed: read?.feed ?? publicationRead(view.server),
                room: (id) => read ? read.room(id) : heldRoom(id, app!.store),
              });
              extensions['org.matrix.msc4354.sticky_events'] = sticky.response;
              state.sticky = sticky.state;
              relevant ||= sticky.relevant;
            }
            const e2ee = await e2eeExtension({
              enabled: request.extensions.e2ee?.enabled ?? false,
              server: view.server,
              tenant: view.tenant,
              device,
              keyPools: local !== undefined
                ? 'archive'
                : privateStreams
                ? 'owned'
                : 'peer',
              since: previous === null
                ? null
                : previous.e2ee?.deviceCut ?? previous.deviceBaseline,
              through: deviceCut,
              previousPoolSeq: previous?.e2ee?.poolSeq,
            });
            if (e2ee !== null) {
              extensions.e2ee = e2ee.response;
              state.e2ee = e2ee.state;
              relevant ||= e2ee.relevant;
            }
            signal?.throwIfAborted();
            return {
              relevant,
              value: {
                state,
                response: {
                  lists: selection.lists,
                  rooms: payloads.rooms,
                  extensions,
                },
              },
            };
          },
        );
        if (local !== undefined) {
          const pos = await local.publish(device, lease, captured.state);
          // Like ordinary local sync, no archived inbox is delivered or ACKed.
          if (toDevice?.enabled) {
            captured.response.extensions.to_device = {
              next_batch: pos,
              events: [],
            };
          }
          return { ...captured.response, pos };
        }
        return await publishSlidingResponse({
          tenant: app!.tenant,
          domain,
          device,
          session: input.session,
          portableToken: input.portableToken,
          lease,
          ...captured,
          toDevice: liveInbox,
          connection: request.connId,
          retire: completion!.retireIn,
          signal,
        });
      }
      return app === undefined ? await deliver() : await withPresenceSync(
        app.server,
        input.userId,
        request.setPresence,
        device,
        deliver,
      );
    },
  );
}
