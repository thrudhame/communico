import { join } from '@std/path';
import { createHash } from 'node:crypto';
import { ARCHIVE_MANIFEST } from '#engine/backup/archive-payloads.ts';
import { decodeManifest } from '#engine/backup/manifest.ts';
import type { ClientAuthView } from '#engine/auth-context.ts';
import { readPositionFor } from '#engine/client/room.ts';
import type { LocalStartup } from '#engine/client/startup.ts';
import {
  admittedClientEvents,
  joinedMemberProfiles,
  memberRows,
  type StateView,
} from '#engine/client/state.ts';
import { admitState } from '#engine/client/state-admission.ts';
import { memberFilters } from '#engine/client/state-request.ts';
import type {
  EventReadView,
  HistoryReadView,
} from '#engine/client/timeline.ts';
import type { setClientTyping } from '#engine/client/typing.ts';
import type { sendEvent } from '#engine/client/write.ts';
import { canSeeEventAt } from '#engine/client/visibility.ts';
import type { setReceipt } from '#engine/receipts.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { keyRequestTimeout, localQuery, queryRequest } from '#engine/e2ee.ts';
import { encodeEnvelope, transactionPdu } from '#engine/federation-envelope.ts';
import { config as loadedConfig } from '#engine/config.ts';
import { domainOf, localpartOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { buildInTx } from '#engine/room/build.ts';
import {
  assertLocalAnnotation,
  evaluateLocalEvent,
  eventDeliveryDestinations,
  joinedRoomUsers,
} from '#engine/room/ingest.ts';
import {
  capturedRoom,
  parseCursor,
  type RoomRead,
  roomSchema,
  type RoomTx,
} from '#engine/room/index.ts';
import { foldLocalRoom } from '#engine/room/local-cut.ts';
import { retainedPrejoinDeparture } from '#engine/federation/invites.ts';
import { dispatchBatch, startSender } from '#engine/federation/sender.ts';
import {
  FederationHttpError,
  federationRefusal,
} from '#engine/federation/client.ts';
import { sendVerdicts } from '#engine/federation/responses.ts';
import { eduQueues } from '#engine/federation/edus.ts';
import { presencePush } from '#engine/federation/ephemeral.ts';
import { isBlocked } from '#engine/federation/peers.ts';
import {
  captureCommittedPresence,
  receiptThreadId,
  requireReceiptThread,
} from '#engine/server/ephemeral.ts';
import {
  type DispatchEnvelope,
  enqueueRoomDelivery,
  UnattemptedBatch,
} from '#engine/server/delivery.ts';
import { relationOf } from '#engine/server/project.ts';
import { readRemoteKeyCut } from '#engine/server/remote-devices.ts';
import { receiptOperations } from '#engine/server/receipt-operations.ts';
import {
  type FeedRow,
  membershipOf,
  publicationRead,
  receiptRelationRead,
  roomsFor,
} from '#engine/server/read.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { recoveryState } from '#engine/server/recovery.ts';
import {
  boundFutureToken,
  parsePosition,
  parseStreamToken,
} from '#engine/client/tokens.ts';
import {
  type LocalSlidingRead,
  type SlidingInput,
  slidingSync,
} from '#engine/sliding-sync/index.ts';
import type { Conn } from '#engine/store/db.ts';
import type { Store, StoreConfig } from '#engine/store/index.ts';
import type { CapturedOwner, CapturedQuery } from '#engine/store/inspect.ts';
import { inspectSnapshot } from '#engine/store/inspect.ts';
import { removeOwned } from '#engine/store/files.ts';
import {
  copyVerifiedArchiveDb,
  restoreArchiveRoot,
} from '#engine/store/restore-archive.ts';
import { lookupArchivedToken } from '#engine/tenant/auth.ts';
import { getAccountData } from '#engine/tenant/accountdata.ts';
import { loadFilter } from '#engine/tenant/filters.ts';
import { getPublicProfile } from '#engine/tenant/profiles.ts';
import { rulesetFor } from '#engine/tenant/pushrules.ts';
import {
  bounded,
  type Json,
  type KeyLimits,
  limitEntries,
} from '#engine/tenant/e2ee.ts';
import { capturedTenant, type TenantRead } from '#engine/tenant/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { beginPosition, commitPosition } from '#engine/tenant/sliding-sync.ts';
import type { Signer } from '#engine/room/signer.ts';
import {
  captureTyping,
  replaceTypingSource,
  setTyping,
  typingIn,
  typingSeq,
} from '#engine/typing.ts';
import {
  assembleSyncView,
  classicDurableHeads,
  type SyncInputs,
} from '#engine/syncfeed.ts';
import { emptySyncDelivery } from '#engine/client/sync-publication.ts';
import { prepareArchivedSigner } from './control.ts';
import { archivedHeldDestinations } from './egress-custody.ts';
import { readPublicationIdentity } from './ownership.ts';
import { archivedFacadeBinding } from './pairing.ts';
import {
  isLocalFilter,
  loadLocalFilter,
  storeLocalFilter,
} from './local-filters.ts';
import {
  appendLocalReceipt,
  appendLocalRoomEvent,
  finishLocalCustody,
  loadArchiveFile,
  type LocalCustodyVerdict,
  localRestoreSealed,
  type LogIdentity,
  readLocalRoomPdu,
  readRestoreCut,
  requireOpenRestoreLog,
  reserveLocalCustody,
  restoreLogIdentity,
  restoreLogWriteTx,
} from './restore-log.ts';

type LocalView = LocalRoomStateReads & {
  clientAuthView: ClientAuthView;
  localStartup: LocalStartup;
  stateView: StateView;
  eventReadView: EventReadView;
  historyReadView: HistoryReadView;
  queryKeys(requester: string, body: unknown): Promise<Json>;
  prepareRoomSigner(): Promise<Signer>;
  sendEvent: typeof sendEvent;
  setTyping: typeof setClientTyping;
  setReceipt: typeof setReceipt;
  syncFor(input: SyncInputs): Promise<Record<string, unknown>>;
  slidingSync(input: SlidingInput): ReturnType<typeof slidingSync>;
};

/** Query the same public-key views as live clients, from a fixed archive cut. */
export async function queryArchivedKeys(
  tenant: TenantRead,
  server: Pick<CapturedOwner, 'readOnly'>,
  requester: string,
  body: unknown,
  limits: KeyLimits,
): Promise<Json> {
  const entries = queryRequest(body, limits);
  keyRequestTimeout(body);
  const local = entries.filter(([user]) =>
    domainOf(user) === tenant.serverName
  );
  const remote = entries.filter(([user]) =>
    domainOf(user) !== tenant.serverName
  );
  const failures: Json = Object.create(null);
  const response = await localQuery(tenant, local, requester, limits, failures);
  if (!remote.length) return response;
  const fields = ['device_keys', 'master_keys', 'self_signing_keys'] as const;
  let count = Object.values(response.device_keys as Json).reduce<number>(
    (sum, keys) => sum + Object.keys(keys as Json).length,
    0,
  );
  for (
    const field of ['master_keys', 'self_signing_keys', 'user_signing_keys']
  ) {
    count += Object.keys(response[field] as Json).length;
  }
  const remoteMasters: Array<
    { user: string; key: Json; signingRevision: number }
  > = [];
  await server.readOnly(async function readArchivedRemoteKeys(conn) {
    for (const [user, ids] of remote) {
      const { cached, signingRevision } = await readRemoteKeyCut(
        conn,
        user,
        ids,
        requester,
      );
      if (cached === null) {
        failures[domainOf(user)!] = {
          errcode: 'M_UNAVAILABLE',
          error: 'remote keys unavailable',
        };
        continue;
      }
      for (const field of fields) {
        const value = (cached[field] as Json | undefined)?.[user];
        if (value === undefined) continue;
        count += field === 'device_keys'
          ? Object.keys(value as Json).length
          : 1;
        limitEntries(count, limits.maxkeys);
        if (field === 'master_keys') {
          remoteMasters.push({
            user,
            key: value as Json,
            signingRevision: signingRevision!,
          });
        } else (response[field] as Json)[user] = value;
      }
    }
  });
  if (remoteMasters.length) {
    await tenant.tx(async function mergeArchivedRemoteSignatures(tx) {
      const masters = response.master_keys as Json;
      for (const { user, key, signingRevision } of remoteMasters) {
        const id = Object.keys(key.keys as Json)[0].slice(8);
        masters[user] = await tx.keySignatures.remoteView(
          key,
          user,
          id,
          requester,
          signingRevision,
        );
      }
    }, { readOnly: true });
  }
  bounded(response, limits.maxrequestbytes);
  return response;
}

/** Only the inspection owner opens database files. The app receives scoped
 * readers, never a replica identity, write transaction or archived worker. */
export async function openLocalView(
  config: StoreConfig,
  store: Store,
  serverName: string,
) {
  const db = await store.server();
  const identity = await db.tx(async function recoverOpenLocalLog(conn) {
    return await localRestoreSealed(conn)
      ? null
      : await restoreLogIdentity(conn);
  }, { readOnly: true });
  if (identity === null) return;
  const ready = Promise.withResolvers<LocalView>();
  const release = Promise.withResolvers<void>();
  const finished = inspectLocalView(
    config,
    store,
    serverName,
    identity,
    ready.resolve,
    release.promise,
  );
  void finished.catch(ready.reject);
  const app = await ready.promise;
  return {
    app,
    close: function closeLocalView() {
      release.resolve();
      return finished;
    },
  };
}

async function inspectLocalView(
  config: StoreConfig,
  store: Store,
  serverName: string,
  identity: LogIdentity,
  ready: (app: LocalView) => void,
  release: Promise<void>,
) {
  const db = await store.server();
  const archive = identity.archiveDigest;
  const typingSource = 'restore-' + identity.id;
  const root = restoreArchiveRoot(config.dir);
  const manifest = await loadArchiveFile(
    db,
    root,
    {
      locator: {
        archive,
        owner: ARCHIVE_MANIFEST,
        key: [],
        files: [ARCHIVE_MANIFEST],
      },
    },
    ARCHIVE_MANIFEST,
    async function readLocalManifest(fd) {
      return decodeManifest(JSON.parse(await fd.readFile('utf8')));
    },
  );
  if (manifest.serverName !== serverName) {
    throw new Error('restore view server identity differs');
  }
  const workspace = await Deno.makeTempDir({
    dir: config.dir,
    prefix: '.local-view-',
  });
  try {
    const files = [];
    for (const { kind, id, path } of manifest.databases) {
      await loadArchiveFile(
        db,
        root,
        { locator: { archive, owner: path, key: [], files: [path] } },
        path,
        (fd) => copyVerifiedArchiveDb(fd, join(workspace, path)),
      );
      files.push({ kind, id, path: path.slice('store/'.length) });
    }
    await inspectSnapshot(config, join(workspace, 'store'), files, workspace, {
      server: serverSchema,
      tenant: tenantSchema,
      room: roomSchema,
    }, async function serveLocalCut(snapshot) {
      const server = snapshot.owner(
        snapshot.files.find((file) => file.kind === 'server')!,
      );
      const tenants = new Map(
        snapshot.files.flatMap((file) =>
          file.kind === 'tenants'
            ? [[file.id!, snapshot.owner(file)] as const]
            : []
        ),
      );
      const rooms = new Map(
        snapshot.files.flatMap((file) =>
          file.kind === 'rooms'
            ? [[file.id!, snapshot.owner(file)] as const]
            : []
        ),
      );
      const selected = tenants.get(serverName);
      if (selected === undefined) {
        throw new Error('restore view tenant missing');
      }
      const tenant = capturedTenant(serverName, selected);
      const archiveServer = { query: server.query, tx: server.readOnly };
      const read: RoomRead['store'] = {
        server: () => Promise.resolve(archiveServer),
        tenants: () => Promise.resolve([...tenants.keys()]),
        tenant(id) {
          const owner = tenants.get(id);
          if (!owner) return Promise.reject(new Deno.errors.NotFound(id));
          return Promise.resolve({ tx: owner.readOnly });
        },
      };
      const owners = new Map(
        manifest.databases.filter((file) => file.kind === 'rooms').map((
          file,
        ) => [file.id!, file.path]),
      );
      function archivedRoom(id: string) {
        const owner = rooms.get(id);
        return owner === undefined ? null : capturedRoom(read, id, owner);
      }
      async function captureRoomCut(signal?: AbortSignal) {
        return await db.tx(
          function captureCommittedRoomEntries(conn) {
            return readRestoreCut(conn, 'local-room');
          },
          { readOnly: true, signal },
        );
      }
      function loadRoomAt(
        cut: Awaited<ReturnType<typeof captureRoomCut>>,
        id: string,
      ) {
        const archival = archivedRoom(id);
        return archival === null
          ? Promise.resolve(null)
          : materializedRoom(archival, localRoomEntries(cut, id, identity));
      }
      const archivedHeads = await classicDurableHeads(archiveServer, tenant);
      const archivedPosition = await readPublicationIdentity(archiveServer);
      const archivedEpoch = (await recoveryState(archiveServer))?.epoch;
      const base = archivedHeads.eSeq;
      function roomReadAt(
        cut: Awaited<ReturnType<typeof captureRoomCut>>,
      ): LocalSlidingRead {
        const pending = new Map<string, ReturnType<typeof loadRoomAt>>();
        const latest = new Map<string, number>();
        for (const { entry, ordinal } of cut.entries) {
          latest.set(entry.resource, base + ordinal);
        }
        function loadRoom(id: string) {
          const prior = pending.get(id);
          if (prior !== undefined) return prior;
          const loaded = loadRoomAt(cut, id);
          pending.set(id, loaded);
          return loaded;
        }
        return {
          server: archiveServer,
          head: base + cut.through,
          activity: function roomActivity(id) {
            return latest.get(id) ?? 0;
          },
          feed: localPublications(server, async function localFeed(id) {
            return roomFeed(id, base, (await loadRoom(id))?.publications ?? []);
          }),
          async room(id) {
            return (await loadRoom(id))?.room ?? null;
          },
          departure: (invite) =>
            Promise.resolve(retainedPrejoinDeparture(invite)),
        };
      }
      async function captureHistoryRoom(roomId: string) {
        const cut = await captureRoomCut();
        const loaded = await loadRoomAt(cut, roomId);
        if (loaded === null) throw roomMissing(roomId);
        return {
          room: loaded.room,
          tenant,
          server: archiveServer,
          domain: identity.id,
          head: base + cut.through,
          feed: localPublications(server, function historyFeed() {
            return Promise.resolve(roomFeed(roomId, base, loaded.publications));
          }),
        };
      }
      function prepareRoomSigner() {
        return server.readOnly(function readSigningAuthority(conn) {
          return prepareArchivedSigner(conn, serverName, identity.oldBinding);
        });
      }
      const binding = await server.readOnly(
        async function readArchivedBinding(conn) {
          const binding = await archivedFacadeBinding(conn, serverName);
          if (binding.fingerprint !== identity.oldBinding) {
            throw new Error('restore view binding differs');
          }
          return binding.grant.body.transcript.body.context;
        },
      );
      const heldDestinations = loadedConfig().federation.enabled
        ? await server.readOnly(function readArchivedLanes(conn) {
          return archivedHeldDestinations(
            conn,
            binding.id,
          );
        })
        : null;
      async function isClearLane(destination: string) {
        return heldDestinations !== null &&
          !heldDestinations.has(destination) &&
          !await isBlocked(archiveServer, destination);
      }
      async function clearRoomAudience(users: ReadonlySet<string>) {
        const destinations = new Set([...users].map(domainOf));
        destinations.delete(serverName);
        const eligible = [];
        for (const destination of destinations) {
          if (await isClearLane(destination)) eligible.push(destination);
        }
        return eligible;
      }
      const edus = eduQueues(
        function isLocal(user) {
          return domainOf(user) === serverName;
        },
        function wakeEdu(destination) {
          sender?.wake(destination);
        },
      );
      async function settleLocalDispatch(
        envelope: DispatchEnvelope,
        verdict: LocalCustodyVerdict,
      ) {
        const completed = await restoreLogWriteTx(
          db,
          function finishDispatch(conn) {
            return finishLocalCustody(conn, identity, envelope, verdict);
          },
        );
        if (!completed) {
          // Retained replay owns this exact batch now. Neither success nor a
          // refusal can change its frozen rows or the ordinary peer ladder.
          throw new UnattemptedBatch('sealed restore owns local custody');
        }
      }
      const sender = heldDestinations === null ? null : startSender({
        store,
        signer: { serverName },
        drainEdus: edus.drain,
        publication: {
          order: 'restore',
          pdu: (room, event) => readLocalRoomPdu(db, identity.id, room, event),
          transactionId: () => restoreTransactionId(identity.id),
        },
        recovery: {
          destinations: () => Promise.resolve([]),
          async select() {
            return await localRestoreSealed(db) ? 'held' : null;
          },
        },
        async dispatch(envelope) {
          if (!await isClearLane(envelope.destination)) {
            throw unavailable('archived federation lane awaits home');
          }
          const signer = await prepareRoomSigner();
          const saved = await restoreLogWriteTx(db, function reserve(conn) {
            return reserveLocalCustody(conn, identity, envelope);
          });
          if (saved) {
            if ('pdus' in saved) return { pdus: saved.pdus };
            throw new FederationHttpError(
              saved.status,
              true,
              saved.errcode,
              saved.error,
            );
          }
          let response: unknown;
          try {
            response = await dispatchBatch(db, signer, envelope);
          } catch (error) {
            const refusal = federationRefusal(error);
            if (refusal) await settleLocalDispatch(envelope, refusal);
            throw error;
          }
          const pdus = sendVerdicts(response);
          await settleLocalDispatch(envelope, { status: 200, pdus });
          return response;
        },
      });
      async function roomAudience(
        roomId: string,
        user: string,
        cut: Awaited<ReturnType<typeof readRestoreCut>>,
      ) {
        const archival = archivedRoom(roomId);
        if (archival === null) return null;
        const { room } = await materializedRoom(
          archival,
          localRoomEntries(cut, roomId, identity),
        );
        return await room.tx(async function readAudience(tx) {
          const stay = await tx.segments.openStay();
          const group = stay === null ? null : await tx.state.current(stay.id);
          if (group === null) return null;
          const users = await joinedRoomUsers(
            tx,
            await tx.state.groupMap(group),
          );
          if (!users.has(user)) return null;
          return await clearRoomAudience(users);
        });
      }
      let presenceSequence = 0;
      const sentPresence = new Map<string, number>();
      async function publishSyncPresence(
        input: Pick<SyncInputs, 'userId' | 'setPresence' | 'signal'>,
        cut: Awaited<ReturnType<typeof readRestoreCut>>,
        seq: number,
        received: number,
      ) {
        if (sender === null || input.setPresence === undefined) return;
        const audience = new Set<string>();
        // Local mode cannot change membership, so the archived join index
        // enumerates candidates; the folded room is the admission authority.
        const rooms = await roomsFor(archiveServer, input.userId);
        for (const { roomId, membership } of rooms) {
          if (membership !== 'join') continue;
          const targets = await roomAudience(roomId, input.userId, cut);
          for (const destination of targets ?? []) {
            audience.add(destination);
          }
        }
        // A slower older request must not republish after a newer request's
        // EDU has already drained from the coalescing queue.
        if (
          input.signal?.aborted || seq <= (sentPresence.get(input.userId) ?? 0)
        ) return;
        sentPresence.set(input.userId, seq);
        const push = presencePush(
          input.userId,
          input.setPresence,
          received,
          null,
        );
        for (const destination of audience) {
          edus.queuePresence(destination, push, seq);
        }
      }
      ready({
        prepareRoomSigner,
        async slidingSync(input) {
          const received = Date.now();
          const seq = ++presenceSequence;
          const { request, signal } = input;
          const limits = loadedConfig().slidingsync;
          let cut: Awaited<ReturnType<typeof captureRoomCut>> | undefined;
          function requireUnsealed(conn: Conn) {
            // The coordinator has checked the device generation in the
            // immutable archive. Only the live log's seal can close this lane.
            return requireOpenRestoreLog(conn, identity);
          }
          const response = await slidingSync(input, {
            server: archiveServer,
            tenant,
            store,
            wakeServer: db,
            domain: identity.id,
            async capture() {
              cut = await captureRoomCut(signal);
              return roomReadAt(cut);
            },
            begin(device) {
              return restoreLogWriteTx(db, function beginLocalPosition(conn) {
                signal?.throwIfAborted();
                return beginPosition(
                  conn,
                  device,
                  request.connId,
                  request.pos,
                  limits,
                  Date.now(),
                  requireUnsealed,
                );
              }, { signal });
            },
            publish(device, lease, state) {
              return restoreLogWriteTx(
                db,
                async function publishLocalPosition(conn) {
                  signal?.throwIfAborted();
                  const pos = await commitPosition(
                    conn,
                    device,
                    lease,
                    state,
                    limits,
                    Date.now(),
                    identity.id,
                    requireUnsealed,
                  );
                  signal?.throwIfAborted();
                  return pos;
                },
                { signal },
              );
            },
          });
          if (cut !== undefined) {
            await publishSyncPresence(
              { ...input, setPresence: request.setPresence },
              cut,
              seq,
              received,
            );
          }
          return response;
        },
        async setReceipt(roomId, userId, type, eventId, opts = {}) {
          if (type !== 'm.read') {
            throw unavailable('receipt requires ordinary room operation');
          }
          const archival = archivedRoom(roomId);
          if (archival === null) throw roomMissing(roomId);
          const committed = await restoreLogWriteTx(
            db,
            async function appendReceipt(conn) {
              const cut = await readRestoreCut(conn, 'local-room');
              const entries = localRoomEntries(cut, roomId, identity);
              const { room } = await materializedRoom(archival, entries);
              return await room.tx(async function admitReceipt(tx) {
                const stay = await tx.segments.openStay();
                const group = stay === null
                  ? null
                  : await tx.state.current(stay.id);
                const state = group === null
                  ? new Map<string, string>()
                  : await tx.state.groupMap(group);
                const users = await joinedRoomUsers(tx, state);
                const membershipEvent = state.get('m.room.member\0' + userId);
                if (!users.has(userId) || membershipEvent === undefined) {
                  throw new MatrixError(
                    403,
                    'M_FORBIDDEN',
                    'not joined to ' + roomId,
                  );
                }
                if (
                  !await canSeeEventAt(userId, tx, eventId, group ?? undefined)
                ) {
                  throw new MatrixError(
                    404,
                    'M_NOT_FOUND',
                    'event not found in room',
                  );
                }
                if (opts.threadId === null) {
                  throw new MatrixError(
                    400,
                    'M_INVALID_PARAM',
                    'thread_id must be a non-empty string',
                  );
                }
                const threadId = receiptThreadId(opts.threadId);
                const archived = receiptRelationRead(archiveServer, roomId);
                const local = new Map(
                  entries.map(({ room }) => [room.pdu.event_id!, room.pdu]),
                );
                await requireReceiptThread(
                  localReceiptRelations(tx, archived, local),
                  eventId,
                  threadId,
                );
                const mark = {
                  roomId,
                  userId,
                  receiptType: type,
                  eventIds: [eventId],
                  ts: Date.now(),
                  threadId,
                  admission: { membershipEvent },
                };
                const history = await receiptOperations(archiveServer, userId);
                const audience = await clearRoomAudience(users);
                const ordinal = await appendLocalReceipt(
                  conn,
                  identity,
                  binding.node,
                  mark,
                  history,
                );
                return { mark, ordinal, audience };
              });
            },
            { signal: opts.signal },
          );
          for (const destination of committed.audience) {
            edus.queueReceipt(destination, committed.mark, committed.ordinal);
          }
        },
        async setTyping(room, user, active, timeout, device) {
          const received = Date.now();
          const cut = await db.tx((tx) => readRestoreCut(tx, 'local-room'), {
            readOnly: true,
          });
          const audience = await roomAudience(room, user, cut);
          if (
            audience === null ||
            !await setTyping(
              archiveServer,
              room,
              user,
              active,
              timeout,
              { deviceId: '', generation: 0, ...device, source: typingSource },
              received,
            )
          ) throw new MatrixError(403, 'M_FORBIDDEN', 'not joined to ' + room);
          const typing = typingIn(room).userIds.includes(user);
          const seq = typingSeq();
          for (const destination of audience) {
            edus.queueTyping(destination, room, user, typing, seq);
          }
        },
        async sendEvent(
          roomId,
          userId,
          type,
          content,
          deviceId,
          txnId,
          generation,
          _session,
          stickyDurationMs = null,
        ) {
          // Refuse operations that need home before reading archived room
          // existence or receipts. Those facts cannot authorize the operation.
          if (
            type === 'm.room.member' || type === 'm.room.create' ||
            type === 'm.room.redaction'
          ) {
            throw unavailable('event requires ordinary room operation');
          }
          const room = archivedRoom(roomId);
          const owner = owners.get(roomId);
          if (room === null || owner === undefined) throw roomMissing(roomId);
          const device = deviceId === null || generation === undefined
            ? undefined
            : {
              localpart: localpartOf(userId),
              deviceId,
              generation,
            };
          const endpoint = { kind: 'send', roomId, eventType: type } as const;
          const queued: string[] = [];
          const result = await restoreLogWriteTx(
            db,
            async function appendSend(conn) {
              const cut = await readRestoreCut(conn, 'local-room');
              const entries = localRoomEntries(cut, roomId, identity);
              if (device !== undefined) {
                const previous = await tenant.tx(
                  async function archivedReceipt(tx) {
                    const completed = await tx.txns.lookup(
                      device,
                      endpoint,
                      txnId,
                    );
                    return {
                      completed,
                      pending: completed === null &&
                        await tx.txns.submission(device, endpoint, txnId) !==
                          null,
                    };
                  },
                );
                if (previous.completed !== null) {
                  return { event_id: previous.completed };
                }
                if (previous.pending) {
                  throw unavailable('archived send awaits home');
                }
                const retry = entries.find(({ room }) => {
                  const txn = room.transaction;
                  return room.pdu.type === type && txn?.id === txnId &&
                    txn.device.localpart === device.localpart &&
                    txn.device.deviceId === device.deviceId &&
                    txn.device.generation === device.generation;
                });
                if (retry !== undefined) {
                  return { event_id: retry.room.pdu.event_id! };
                }
              }
              if (
                (await membershipOf(archiveServer, roomId, userId))
                  ?.membership !== 'join'
              ) {
                throw new MatrixError(
                  403,
                  'M_FORBIDDEN',
                  'not joined to ' + roomId,
                );
              }
              const permit = await prepareRoomSigner();
              if (permit.admit === undefined) {
                throw new Error('archive permit lacks commit fence');
              }
              const { room: current } = await materializedRoom(room, entries);
              const built = await current.tx(async function authorLocal(tx) {
                const partial = {
                  type,
                  sender: userId,
                  content,
                  ...(stickyDurationMs === null
                    ? {}
                    : { msc4354_sticky: { duration_ms: stickyDurationMs } }),
                };
                await assertLocalAnnotation(tx, partial);
                // buildInTx registers its permit at the caller's actual writer,
                // not at the immutable archive's read boundary.
                const pdu = await buildInTx(
                  {
                    ...tx,
                    admit: (check) => conn.admit(check),
                  },
                  roomId,
                  partial,
                  permit,
                );
                const admission = await evaluateLocalEvent(
                  tx,
                  roomId,
                  pdu,
                  permit,
                );
                if (admission.standing !== 'accepted') {
                  throw new MatrixError(
                    403,
                    'M_STATE_REJECT',
                    'event is not authorized at the local room cut',
                  );
                }
                const destinations = heldDestinations === null
                  ? []
                  : await eventDeliveryDestinations(
                    tx,
                    admission.before,
                    pdu,
                    admission.eventId,
                    serverName,
                  );
                return { pdu, destinations, ...admission };
              });
              const { eventId, pdu, createId, stay } = built;
              if (createId === null) {
                throw new Error('local event has no held create');
              }
              const ordinal = await appendLocalRoomEvent(
                conn,
                identity,
                owner,
                roomId,
                eventId,
                {
                  pdu,
                  createId,
                  stay,
                  ...(device === undefined ? {} : {
                    transaction: {
                      device,
                      id: txnId,
                      bodyDigest: createHash('sha256').update(
                        canonicalJson(content),
                      ).digest('hex'),
                    },
                  }),
                },
                permit.admit,
              );
              for (const destination of built.destinations) {
                if (await isBlocked(archiveServer, destination)) continue;
                if (heldDestinations?.has(destination)) {
                  // Keep the exact send in author order, under the same commit
                  // as the PDU. Only the post-seal custody owner can send it.
                  await reserveLocalCustody(conn, identity, {
                    destination,
                    txnId: restoreTransactionId(identity.id),
                    body: encodeEnvelope(
                      serverName,
                      pdu.origin_server_ts,
                      [transactionPdu(pdu)],
                      [],
                    ),
                  });
                } else queued.push(destination);
              }
              // Log ordinals must not alias ordinary projected room positions.
              await enqueueRoomDelivery(
                conn,
                roomId,
                -ordinal,
                eventId,
                queued,
                Date.now(),
              );
              return { event_id: eventId };
            },
          );
          for (const destination of queued) sender!.wake(destination);
          return result;
        },
        async syncFor(input) {
          const received = Date.now();
          const seq = ++presenceSequence;
          const cut = await captureRoomCut(input.signal);
          const read = roomReadAt(cut);
          const since = input.since;
          const archived = since !== null &&
            archivedPosition !== null &&
            since.domain === archivedPosition.domain &&
            since.epoch === archivedEpoch &&
            boundFutureToken(since, archivedHeads) === since;
          const local = since !== null && since.domain === identity.id &&
            since.epoch === undefined && since.eSeq <= read.head;
          const gapped = since !== null && !archived && !local;
          const resolved = gapped
            ? { ...input, since: null, fullState: true }
            // The old process's typing cursor is not in our local typing stream.
            : archived
            ? { ...input, since: { ...since, tSeq: 0 } }
            : input;
          const response = await assembleSyncView(
            resolved,
            identity.id,
            undefined,
            gapped ? 'facade-gap' : null,
            {
              ...read,
              tenant,
              server: archiveServer,
              local: {
                head: read.head,
                changed: (id, since) => read.activity(id) > since,
              },
              capture: (select) =>
                server.readOnly(async (conn) =>
                  await select(
                    conn,
                    await captureCommittedPresence(conn, input.userId),
                  )
                ),
              typing: captureTyping,
              deliver: emptySyncDelivery,
            },
          );
          await publishSyncPresence(input, cut, seq, received);
          return response;
        },
        clientAuthView: {
          lookup: (token) => lookupArchivedToken(tenant, selected, token),
        },
        localStartup: {
          profile(localpart) {
            return getPublicProfile(tenant, localpart);
          },
          ruleset(localpart) {
            return rulesetFor(tenant, localpart);
          },
          accountData(localpart, room, type) {
            return getAccountData(tenant, localpart, room, type);
          },
          loadFilter(device, localpart, id) {
            if (!isLocalFilter(id)) return loadFilter(tenant, localpart, id);
            if (device === null || device.localpart !== localpart) {
              return Promise.resolve(null);
            }
            return db.tx(function readRestoreFilter(conn) {
              return loadLocalFilter(conn, identity.id, device, id);
            }, { readOnly: true });
          },
          storeFilter(device, doc) {
            return restoreLogWriteTx(
              db,
              async function publishRestoreFilter(conn) {
                await requireOpenRestoreLog(conn, identity);
                return await storeLocalFilter(conn, identity.id, device, doc);
              },
            );
          },
        },
        eventReadView: {
          tenant,
          async requireRoom(roomId) {
            const materialized = await loadRoomAt(
              await captureRoomCut(),
              roomId,
            );
            if (materialized === null) throw roomMissing(roomId);
            return materialized.room;
          },
        },
        historyReadView: { captureRoom: captureHistoryRoom },
        queryKeys(requester, body) {
          return queryArchivedKeys(
            tenant,
            server,
            requester,
            body,
            loadedConfig().e2ee,
          );
        },
        ...localRoomStateReads(captureHistoryRoom, {
          domain: archivedPosition?.domain,
          epoch: archivedEpoch,
          head: base,
        }),
        stateView: {
          tenant,
          requireRoom(roomId) {
            const room = archivedRoom(roomId);
            if (room === null) return Promise.reject(roomMissing(roomId));
            return Promise.resolve(room);
          },
        },
      });
      await release;
      await sender?.stop();
      await replaceTypingSource(db, typingSource, [], () => 0, async () => {});
    });
  } finally {
    await removeOwned(workspace);
  }
}

type HistoryCut = Awaited<ReturnType<HistoryReadView['captureRoom']>>;
type ArchivePosition = { domain?: string; epoch?: string; head: number };

export type LocalRoomStateReads = ReturnType<typeof localRoomStateReads>;

export function localRoomStateReads(
  captureRoom: HistoryReadView['captureRoom'],
  archive: ArchivePosition,
) {
  return {
    async readMembers(roomId: string, userId: string, query: URLSearchParams) {
      const cut = await captureRoom(roomId);
      const leaveAt = await readPositionFor(userId, roomId, cut);
      const filters = memberFilters(query);
      const raw = query.get('at');
      const seq = raw === null ? cut.head : await localMemberSequence(
        cut,
        archive,
        raw,
      );
      const admission = await admitState(
        cut.room,
        {
          userId,
          ceiling: leaveAt ?? cut.head,
          point: { seq },
          allowInvited: raw !== null,
          keys: [['m.room.member', '*']],
        },
        cut.server,
        cut.feed,
      );
      return {
        chunk: await admittedClientEvents(
          cut.room,
          memberRows(admission.rows, filters),
          userId,
          cut.tenant,
          admission,
        ),
      };
    },
    async readJoinedMembers(roomId: string, userId: string) {
      const cut = await captureRoom(roomId);
      if (await readPositionFor(userId, roomId, cut) !== null) {
        throw new MatrixError(403, 'M_FORBIDDEN', 'not joined to ' + roomId);
      }
      const admission = await admitState(
        cut.room,
        {
          userId,
          ceiling: cut.head,
          keys: [['m.room.member', '*']],
        },
        cut.server,
        cut.feed,
      );
      return joinedMemberProfiles(
        await admittedClientEvents(
          cut.room,
          admission.rows,
          userId,
          cut.tenant,
          admission,
        ),
      );
    },
    async readRoomState(roomId: string, userId: string) {
      const cut = await captureRoom(roomId);
      const leaveAt = await readPositionFor(userId, roomId, cut);
      const admission = await admitState(
        cut.room,
        {
          userId,
          ceiling: leaveAt ?? cut.head,
        },
        cut.server,
        cut.feed,
      );
      return await admittedClientEvents(
        cut.room,
        admission.rows,
        userId,
        cut.tenant,
        admission,
      );
    },
  };
}

async function localMemberSequence(
  cut: HistoryCut,
  archive: ArchivePosition,
  raw: string,
) {
  const token = parseStreamToken(raw);
  if (token) {
    if (token.domain === cut.domain) {
      if (token.epoch === undefined && token.eSeq <= cut.head) {
        return token.eSeq;
      }
      throw new MatrixError(
        400,
        'M_INVALID_PARAM',
        'unknown local state token',
      );
    }
    if (
      token.domain !== undefined && token.domain === archive.domain &&
      token.epoch === archive.epoch && token.eSeq <= archive.head
    ) return token.eSeq;
    // The lost facade's unproved sequence cannot index this restore's log.
    return cut.head;
  }
  const position = parsePosition(raw);
  const cursor = position === null ? null : parseCursor(position.payload);
  if (position && cursor) {
    if (position.domain !== cut.domain && position.domain !== archive.domain) {
      return cut.head;
    }
    const row = await cut.room.tx((tx) =>
      tx.segments.step({ ...cursor, inclusive: true }, 'f')
    );
    if (
      row.kind === 'event' && row.cursor.segment === cursor.segment &&
      row.cursor.offset === cursor.offset
    ) {
      const at = await cut.feed.byEvent(cut.room.id, row.event);
      const head = position.domain === cut.domain ? cut.head : archive.head;
      if (at !== null && at.seq <= head) return at.seq - 1;
    }
  }
  throw new MatrixError(400, 'M_INVALID_PARAM', 'unknown state token');
}

export function restoreTransactionId(logId: string) {
  return `restore-${logId}-${crypto.randomUUID()}`;
}

function roomMissing(id: string) {
  return new MatrixError(404, 'M_NOT_FOUND', 'room not found: ' + id);
}

function unavailable(message: string) {
  return new MatrixError(503, 'M_UNAVAILABLE', message);
}

function localRoomEntries(
  cut: Awaited<ReturnType<typeof readRestoreCut>>,
  id: string,
  identity: LogIdentity,
) {
  return cut.entries.flatMap(({ entry, ordinal }) => {
    if (entry.resource !== id) return [];
    if (
      entry.provenance !== 'local' || entry.family !== 'room' ||
      entry.room.logId !== identity.id ||
      entry.locator.archive !== identity.archiveDigest
    ) throw new Error('local room log binding differs');
    return [{ room: entry.room, ordinal }];
  });
}

function localReceiptRelations(
  tx: RoomTx,
  archived: ReturnType<typeof receiptRelationRead>,
  local: ReadonlyMap<string, { content: unknown }>,
): ReturnType<typeof receiptRelationRead> {
  return {
    async known(event) {
      return local.has(event) || await archived.known(event);
    },
    async parent(event) {
      const pdu = local.get(event);
      if (pdu === undefined) return await archived.parent(event);
      const relation = relationOf(pdu.content, event);
      if (relation === null) return null;
      const target = await tx.events.getStatus(relation.relatesTo);
      return target?.standing === 'accepted' && target.grounding === 'grounded'
        ? relation
        : null;
    },
  };
}

async function materializedRoom(
  room: RoomRead,
  entries: ReturnType<typeof localRoomEntries>,
) {
  if (entries.length === 0) return { room, publications: [] };
  return await foldLocalRoom(
    room,
    entries.map(({ room, ordinal }) => ({
      id: room.pdu.event_id!,
      pdu: room.pdu,
      createId: room.createId,
      stay: room.stay,
      ordinal,
    })),
  );
}

function roomFeed(
  room: string,
  base: number,
  publications: Awaited<ReturnType<typeof foldLocalRoom>>['publications'],
): FeedRow[] {
  return publications.map(function feedRow({ event, pos, stay, ordinal }) {
    return { room, event, pos, stay, seq: base + ordinal };
  });
}

function localPublications(
  server: CapturedQuery,
  rows: (room: string) => Promise<FeedRow[]>,
) {
  const held = publicationRead(server);
  async function atSeq(room: string, end: number) {
    return (await rows(room)).findLast((row) => row.seq <= end) ??
      await held.atSeq(room, end);
  }
  return {
    atSeq,
    async atPos(room: string, end: number) {
      return (await rows(room)).findLast((row) => row.pos <= end) ??
        await held.atPos(room, end);
    },
    async byEvent(room: string, event: string) {
      return (await rows(room)).find((row) => row.event === event) ??
        await held.byEvent(room, event);
    },
    async before(room: string, since: number, end: number, limit: number) {
      const next = (await rows(room)).filter((row) =>
        row.seq > since && row.seq <= end
      ).slice(-limit).reverse();
      if (next.length >= limit) return next;
      return [
        ...next,
        ...await held.before(room, since, end, limit - next.length),
      ];
    },
    async ends(room: string, start: number, end: number) {
      const a = await atSeq(room, start);
      const b = await atSeq(room, end);
      return a?.seq === b?.seq
        ? a === null ? [] : [a]
        : [a, b].filter((row) => row !== null).sort((a, b) => a.seq - b.seq);
    },
  };
}
