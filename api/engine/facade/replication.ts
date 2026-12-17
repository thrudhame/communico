// Room-first semantic export and recoverable cross-file application. Journal
// bytes pin the bootstrap/closure before its source watermark can advance.
import type { KeyResolver } from '#engine/room/deps.ts';
import {
  type AppliedAdmission,
  openRoom,
  type Room,
} from '#engine/room/index.ts';
import {
  exportReplicaRoom,
  importReplicaRoom,
  projectRoomReplica,
  type ReplicaRoom,
} from '#engine/room/replica.ts';
import type { Store, StoreConfig } from '#engine/store/index.ts';
import type { Conn } from '#engine/store/db.ts';
import {
  provesBoundRoomBytes,
  readBoundPduDelivery,
} from '#engine/backup/home-archive.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { createHash } from 'node:crypto';
import { domainOf, localpartOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import { contentHashOf } from '#engine/signing-primitives.js';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import { productionKeyResolver } from '#engine/federation/keyresolver.ts';
import {
  facadeRoomAuthor,
  roomAdmissionOf,
  roomBlockReason,
} from '#engine/tenant/roaming-room-admission.ts';
import { roomAuthorityFence } from '#engine/tenant/roaming-room-fence.ts';
import { tenantAuthority } from '#engine/tenant/session-authority.ts';
import { type CommitCheck, commitCheck } from '#engine/store/commit.ts';
import { onProjected } from '#engine/server/project.ts';
import { appendRecord, type Journal } from './journal.ts';
import { notifyExportChange } from './export-wakes.ts';
import type { Grant, Pairings } from './pairing.ts';
import { applyExactRoomScope } from './scopes.ts';
import { withProjectionLock } from '#engine/server/project.ts';
import { readRoomReplicaApplication } from '#engine/room/replica-applications.ts';
import { requireSelectionReady } from './domain-control.ts';
import { roomProjectionRetired } from '#engine/server/notifications.ts';
import { RetainedRoomDropped } from '#engine/room/replica-import.ts';
import { RESTORE_OPERATION_PREFIX } from './restore-log.ts';
import {
  integer,
  LinkError,
  type LinkRecord,
  object,
  RETAINED_ROOM_CAPABILITY,
  type Stream,
  text,
} from './protocol.ts';

function retainedRoomOf(record: LinkRecord, roomId: string) {
  const payload = object(record.payload);
  const restore = object(payload.restore);
  const id = text(restore.id), digest = text(restore.digest);
  const unit = restore.members === undefined ? [restore] : restore.members;
  if (
    payload.kind !== 'retained-room' || payload.roomId !== roomId ||
    record.operationId !== RESTORE_OPERATION_PREFIX + id ||
    !Array.isArray(unit) || !Array.isArray(payload.bytes) ||
    !Array.isArray(payload.evidence) || unit.length === 0 ||
    unit.length !== payload.bytes.length ||
    (restore.members !== undefined && unit.length < 2) ||
    object(unit[0]).id !== id || object(unit[0]).digest !== digest ||
    (restore.local !== undefined && restore.members !== undefined)
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'retained room identity differs',
      400,
    );
  }
  const events: Pdu[] = payload.bytes.map(
    function parseRetainedEvent(value, index) {
      const bytes = text(value), member = object(unit[index]);
      const pdu = object(JSON.parse(bytes));
      if (
        member.id !== record.stream + ':' + text(pdu.event_id) ||
        member.digest !== createHash('sha256').update(bytes).digest('hex')
      ) {
        throw new LinkError(
          'LINK_BAD_RECORD',
          'retained room event digest differs',
          400,
        );
      }
      return pdu as unknown as Pdu;
    },
  );
  return {
    roomId,
    roomVersion: text(payload.roomVersion),
    createId: text(payload.createId),
    retired: text(payload.retired),
    oldBinding: text(payload.oldBinding),
    evidence: payload.evidence as Pdu[],
    events,
    bytes: payload.bytes as string[],
    local: restore.local === undefined ? undefined : {
      archive: text(object(restore.local).archive),
      log: text(object(restore.local).log),
    },
    id,
    digest,
  };
}

async function requireSealedRoomArchive(
  manifest: ReturnType<typeof retainedRoomOf>,
  store: Store,
  config: StoreConfig | undefined,
  replacement: string,
  server: string,
  keyId: string,
) {
  const facts = manifest.local ? [] : manifest.events.map((pdu, index) => ({
    id: pdu.event_id!,
    bytes: manifest.bytes[index],
  }));
  for (const raw of manifest.evidence) {
    const pdu = object(raw);
    const signatures = (pdu.signatures as Pdu['signatures'])?.[server];
    if (typeof signatures?.[keyId] === 'string') {
      facts.push({ id: text(pdu.event_id), bytes: canonicalJson(pdu) });
    }
  }
  if (
    facts.length > 0 && (!config || !await provesBoundRoomBytes(
      config,
      store,
      replacement,
      server,
      manifest,
      manifest.roomId,
      facts,
    ))
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'retained room bytes are absent from the bound archive',
      400,
    );
  }
}

async function requireSealedLocalRoom(
  pairings: Pairings,
  conn: Conn,
  replacement: string,
  manifest: ReturnType<typeof retainedRoomOf>,
) {
  if (!manifest.local) return;
  if (
    !await pairings.provesSealedLocal(conn, replacement, {
      ...manifest.local,
      retired: manifest.retired,
      oldBinding: manifest.oldBinding,
    }, { family: 'room', id: manifest.id, digest: manifest.digest })
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'retained local room event is absent from the confirmed manifest',
      400,
    );
  }
}

async function requireRetainedRoomParents(
  conn: Conn,
  peer: string,
  stream: Stream,
  events: readonly Pdu[],
) {
  const parents = new Set(events.flatMap((event) => [
    ...event.prev_events,
    ...event.auth_events,
  ]));
  for (const parent of parents) {
    const [held] = await conn.query(
      `SELECT 1 FROM facade_records r JOIN facade_record_payloads p ON p.id=r.id
       WHERE r.peer=? AND r.direction='in' AND r.source=? AND r.incarnation=?
       AND r.operation_id=? AND json_extract(p.result_json,'$.disposition')='terminal'
       AND json_extract(p.result_json,'$.receipt.reason')='room-dropped'`,
      [
        peer,
        stream.source,
        stream.incarnation,
        `${RESTORE_OPERATION_PREFIX}${stream.stream}:${parent}`,
      ],
    );
    if (held) throw new RetainedRoomDropped();
  }
}

function manifestOf(raw: unknown): ReplicaRoom {
  const value = object(raw);
  if (
    value.version !== 1 || !Array.isArray(value.stays) ||
    !Array.isArray(value.steps) ||
    !Array.isArray(value.events) || !Array.isArray(value.boundaries)
  ) {
    throw new LinkError('LINK_BAD_RECORD', 'invalid room manifest', 400);
  }
  text(value.roomId);
  text(value.roomVersion);
  const after = integer(value.after), cut = integer(value.cut);
  if (after > cut) {
    throw new LinkError('LINK_DIVERGED', 'regressing source cut');
  }
  return value as unknown as ReplicaRoom;
}

// Room-only replication does not provision a tenant. That absence means
// there is no selected roaming authority here, not that room export failed.
async function roomAdmissionTenant(store: Store, self: string) {
  try {
    return await store.tenant(self);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return null;
  }
}

async function rejectMissingRoomAdmission(
  conn: Conn,
  pairing: string,
  revision: number,
  localpart: string,
) {
  const [required] = await conn.query(
    `SELECT 1 FROM roaming_device_cuts
     WHERE pairing=? AND grant_revision=? AND localpart=? AND source='home'
     AND sequence=1`,
    [pairing, revision, localpart],
  );
  if (required) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'room admission evidence missing',
      503,
    );
  }
}

/** A reverse manifest must carry every proof the Home reader will require. */
export async function verifyReverseRoomAdmissions(
  conn: Conn,
  grant: Grant,
  manifest: Pick<ReplicaRoom, 'events' | 'roomVersion'>,
): Promise<Record<string, unknown>> {
  const { context, key } = grant.body.transcript.body;
  const { id: pairing, server: self, home } = context;
  const { revision } = grant.body;
  const admissions: Record<string, unknown> = Object.create(null);
  for (const event of manifest.events) {
    if (domainOf(event.sender) !== self) continue;
    const id = String(event.event_id);
    const [held] = await conn.query(
      'SELECT proof_json FROM roaming_room_admissions WHERE pairing=? AND grant_revision=? AND event_id=?',
      [pairing, revision, id],
    );
    if (held) {
      admissions[id] = JSON.parse(String(held.proof_json));
    } else if (
      await facadeRoomAuthor(
        event,
        self,
        home,
        key,
        () => Promise.resolve(manifest.roomVersion),
      )
    ) {
      await rejectMissingRoomAdmission(
        conn,
        pairing,
        revision,
        localpartOf(event.sender),
      );
    }
  }
  return admissions;
}

export async function exportRoomReplica(
  store: Store,
  room: Room,
  self: string,
  peer: string,
  pairing: string,
  version?: 1 | 2,
): Promise<LinkRecord | null> {
  const db = await store.server();
  const scope = 'room:' + room.id;
  for (;;) {
    const [binding] = await db.query(
      'SELECT side,node,state,revision,grant_json FROM facade_pairings WHERE id=?',
      [pairing],
    );
    const reverse = binding?.side === 'facade';
    const grant = binding?.grant_json
      ? JSON.parse(String(binding.grant_json)) as Grant
      : null;
    const context = grant?.body.transcript.body.context;
    if (
      !grant || !context || binding?.state !== 'paired' ||
      Number(binding.revision) !== grant.body.revision ||
      context.id !== pairing || context.server !== self ||
      context.node !== binding.node ||
      (reverse
        ? peer !== 'home'
        : binding.side !== 'home' || binding.node !== peer)
    ) {
      throw new LinkError(
        'LINK_UNPAIRED',
        'room export requires active pairing',
        403,
      );
    }
    const wireVersion = version ?? (reverse ? 2 : 1);
    if (reverse && wireVersion !== 2) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'reverse room export requires version 2',
      );
    }
    const source = reverse ? context.node : 'home';
    const incarnation = reverse
      ? grant.body.transcript.body.incarnation
      : pairing;
    const [prior] = await db.query(
      'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
      [peer, pairing, scope],
    );
    const after = prior ? Number(prior.source_cut) : 0;
    const manifest = await exportReplicaRoom(
      room,
      self,
      after,
      wireVersion === 2,
    );
    if (prior && manifest.cut === after) return null;
    const tenant = reverse ? await roomAdmissionTenant(store, self) : null;
    const admissions = tenant
      ? await tenant.tx((conn) =>
        verifyReverseRoomAdmissions(conn, grant, manifest)
      )
      : {};
    const result = await db.tx(async (conn) => {
      const [currentBinding] = await conn.query(
        'SELECT state,revision,grant_json FROM facade_pairings WHERE id=? AND side=?',
        [pairing, reverse ? 'facade' : 'home'],
      );
      if (
        currentBinding?.state !== 'paired' ||
        Number(currentBinding.revision) !== grant.body.revision ||
        currentBinding.grant_json !== canonicalJson(grant)
      ) {
        throw new LinkError(
          'LINK_UNPAIRED',
          'room export requires active pairing',
          403,
        );
      }
      const [current] = await conn.query(
        'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
        [peer, pairing, scope],
      );
      if ((current ? Number(current.source_cut) : 0) !== after) return null;
      const record = await appendRecord(conn, peer, {
        source,
        incarnation,
        stream: scope,
        type: 'room-replica',
        version: wireVersion,
        operationId: wireVersion === 1
          ? `room:${pairing}:${room.id}:${manifest.cut}`
          : `room:${pairing}:${source}:${room.id}:${manifest.cut}`,
        payload: {
          kind: 'room-replica',
          manifest,
          ...(Object.keys(admissions).length ? { admissions } : {}),
        },
      });
      await conn.execute(
        'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,?) ON CONFLICT(peer,incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut',
        [peer, pairing, scope, manifest.cut],
      );
      return record;
    });
    if (result) return result;
  }
}

/** Each retained local participation has an independent export owner. A failed
 * or busy room cannot stop enumeration or hold another room's source watermark.
 * Existing changes are the durable intent, so restart needs no volatile queue. */
export function startRoomExports(options: {
  store: Store;
  self: string;
  peer: string;
  pairing: string;
  version?: 1 | 2;
  changed(streams: readonly Stream[]): void;
  failed(error: unknown, roomId?: string): void;
}) {
  let stopped = false;
  let scanning: Promise<void> | undefined;
  const running = new Map<string, Promise<void>>();
  const rerun = new Set<string>();
  let dirty = false;
  const wake = () => {
    if (stopped) return;
    dirty = true;
    scanning ??= (async () => {
      try {
        do {
          dirty = false;
          try {
            for (const id of await options.store.rooms()) {
              if (stopped) break;
              if (running.has(id)) {
                rerun.add(id);
                continue;
              }
              const job = (async () => {
                try {
                  do {
                    rerun.delete(id);
                    try {
                      const room = await openRoom(options.store, id);
                      // Evidence-only/prejoin files carry no authentic participation.
                      if (!await room.tx((tx) => tx.segments.latestStay())) {
                        continue;
                      }
                      notifyExportChange(
                        await exportRoomReplica(
                          options.store,
                          room,
                          options.self,
                          options.peer,
                          options.pairing,
                          options.version,
                        ),
                        options.changed,
                      );
                    } catch (error) {
                      options.failed(error, id);
                    }
                  } while (!stopped && rerun.delete(id));
                } finally {
                  running.delete(id);
                }
              })();
              running.set(id, job);
            }
          } catch (error) {
            options.failed(error);
          }
        } while (!stopped && dirty);
      } finally {
        scanning = undefined;
      }
    })();
  };
  const unproject = onProjected((store) => {
    if (store === options.store) wake();
  });
  let closed: Promise<void> | undefined;
  return {
    wake,
    close: () =>
      closed ??= (async () => {
        stopped = true;
        unproject();
        await scanning;
        await Promise.all(running.values());
      })(),
  };
}

export class RoomReplicas {
  constructor(
    private readonly store: Store,
    private readonly pairings: Pairings,
    private readonly self: string,
    private readonly keys: KeyResolver,
    private readonly archiveConfig?: () => StoreConfig,
  ) {}

  async scopes(incarnation?: string) {
    const binding = incarnation ??
      (await this.pairings.active()).body.transcript.body.context.id;
    const rows = await (await this.store.server()).query(
      'SELECT scope,source_cut,ready,pending_hash FROM facade_scopes WHERE incarnation=? ORDER BY scope',
      [binding],
    );
    return rows.map((row) => ({
      scope: String(row.scope),
      cut: Number(row.source_cut),
      ready: Number(row.ready) === 1,
      pending: row.pending_hash === null ? null : String(row.pending_hash),
    }));
  }

  async status(roomId: string) {
    const grant = await this.pairings.active();
    const db = await this.store.server();
    const [held] = await db.query(
      'SELECT source_cut,ready,pending_hash FROM facade_scopes WHERE incarnation=? AND scope=?',
      [grant.body.transcript.body.context.id, 'room:' + roomId],
    );
    return held
      ? {
        cut: Number(held.source_cut),
        ready: Number(held.ready) === 1,
        pending: held.pending_hash === null ? null : String(held.pending_hash),
      }
      : null;
  }

  async apply(
    journal: Journal,
    stream: Stream,
    pairing?: string,
  ): Promise<boolean> {
    const connection = pairing
      ? await this.pairings.connection(pairing)
      : undefined;
    const peer = connection ? connection.context.node : 'home';
    const record = await journal.next(peer, stream);
    if (!record) return false;
    if (
      pairing && record.type === RETAINED_ROOM_CAPABILITY.type &&
      record.version === RETAINED_ROOM_CAPABILITY.version
    ) {
      return await this.applyRetained(journal, stream, record, pairing, peer);
    }
    if (
      record.type !== 'room-replica' ||
      (record.version !== 1 && record.version !== 2) ||
      (connection && record.version !== 2)
    ) {
      throw new LinkError('LINK_CAPABILITY_MISMATCH', 'not a room replica');
    }
    const payload = object(record.payload);
    if (payload.kind !== 'room-replica') {
      throw new LinkError('LINK_BAD_RECORD', 'unknown room operation', 400);
    }
    const manifest = manifestOf(payload.manifest);
    const admissions = payload.admissions === undefined
      ? {}
      : object(payload.admissions);
    const scope = 'room:' + manifest.roomId;
    const { store, keys, self } = this;
    const quarantine = this.quarantine.bind(this);
    const grant = connection?.grant;
    return await applyExactRoomScope({
      db: await this.store.server(),
      pairings: this.pairings,
      self: this.self,
      journal,
      stream,
      record,
      peer,
      roomId: manifest.roomId,
      // Publication and drop share this lifecycle turn. Import and projection
      // run outside it; only capture of the generation and stage insert pair.
      withLifecycle: function withRoomReplicaLifecycle(operation) {
        return withProjectionLock(store, operation);
      },
      scope,
      after: manifest.after,
      cut: manifest.cut,
      pairing,
      // A reverse bootstrap either extends our own retained room export or
      // carries authentic participation by an account selected for this peer.
      // The room owner still verifies every event before installing anything.
      authorize: connection
        ? async (conn) => {
          const [known] = await conn.query(
            'SELECT 1 FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
            [peer, pairing!, scope],
          );
          if (known) return;
          const openings = new Set(
            manifest.stays.map((stay) => stay.opening.eventId),
          );
          let participation = false;
          for (const event of manifest.events) {
            if (
              !openings.has(String(event.event_id)) ||
              event.type !== 'm.room.member' ||
              event.sender !== event.state_key ||
              domainOf(event.sender) !== this.self ||
              event.content?.membership !== 'join'
            ) continue;
            participation = true;
            const [selected] = await conn.query(
              'SELECT 1 FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
              [peer, pairing!, 'auth:' + event.sender],
            );
            if (selected) return;
          }
          if (participation) {
            requireSelectionReady(
              false,
              'room awaits selected account participation',
            );
          }
          throw new LinkError(
            'LINK_IDENTITY_MISMATCH',
            'room has no selected account participation',
            403,
          );
        }
        : undefined,
      readOwner: function readApplication(attempt) {
        return readRoomReplicaApplication(store, manifest.roomId, attempt);
      },
      projectOwner: function projectApplication(receipt) {
        return projectRoomReplica(store, self, receipt.projection);
      },
      applyOwner: async function applyRoomReplica(admission, attempt) {
        const outcome = await importReplicaRoom(store, manifest, {
          self,
          keys,
          signatureUnion: record.version === 2,
          home: !connection,
          admit: admission.nativeCheck,
          attempt,
          quarantine: grant
            ? function quarantineRoomEvents(events) {
              return quarantine(
                grant,
                manifest,
                events,
                admissions,
                admission.nativeCheck,
              );
            }
            : undefined,
        });
        return outcome && ('result' in outcome || 'disposition' in outcome)
          ? outcome
          : undefined;
      },
    });
  }

  private async applyRetained(
    journal: Journal,
    stream: Stream,
    record: LinkRecord,
    pairing: string,
    peer: string,
  ): Promise<boolean> {
    const { store, keys, self, pairings, archiveConfig } = this;
    const db = await store.server();
    const scope = stream.stream;
    if (!scope.startsWith('room:!')) {
      throw new LinkError(
        'LINK_BAD_RECORD',
        'retained room stream differs',
        400,
      );
    }
    const roomId = scope.slice('room:'.length);
    return await applyExactRoomScope({
      db,
      pairings,
      self,
      journal,
      stream,
      record,
      peer,
      roomId,
      scope,
      pairing,
      after: null,
      cut: null,
      withLifecycle: function withRetainedRoomLifecycle(operation) {
        return withProjectionLock(store, operation);
      },
      readOwner: function readRetainedRoomApplication(attempt) {
        return readRoomReplicaApplication(store, roomId, attempt);
      },
      projectOwner: function projectRetainedRoomApplication(receipt) {
        return projectRoomReplica(store, self, receipt.projection);
      },
      async applyOwner(admission, attempt) {
        try {
          const manifest = retainedRoomOf(record, roomId);
          const { retired, seal } = await db.tx(
            async function readRetiredKey(conn) {
              await requireSealedLocalRoom(pairings, conn, pairing, manifest);
              const retired = await pairings.retiredReplayKey(
                conn,
                manifest.retired,
                manifest.oldBinding,
                pairing,
              );
              if (manifest.local && retired.retirementKind === 'ordinary') {
                throw new LinkError(
                  'LINK_BAD_RECORD',
                  'key retired before local mode',
                  400,
                );
              }
              return {
                retired,
                seal: await pairings.confirmedRestoreSeal(conn, pairing),
              };
            },
          );
          if (seal) {
            await requireSealedRoomArchive(
              manifest,
              store,
              archiveConfig?.(),
              pairing,
              self,
              retired.keyId,
            );
          }
          const pub = await importPublicKeyFromRaw(
            matrixBase64(retired.publicKey, 32),
          );
          const original = productionKeyResolver({
            getVerifyKey: function getRetiredKey() {
              return Promise.resolve(pub);
            },
          });
          const retainedKeys = function retainedKeys(
            candidate: boolean,
          ): KeyResolver {
            return {
              async verifyEventSignature(args) {
                if (args.server !== self || args.keyId !== retired.keyId) {
                  return await keys.verifyEventSignature(args);
                }
                return (candidate ||
                  args.minValidUntilMs <= retired.retiredAt) &&
                  await original.verifyEventSignature(args);
              },
            };
          };
          const outcome = await importReplicaRoom(store, {
            ...manifest,
            retiredKey: retired.keyId,
            retiredAt: retired.retiredAt,
            sealedCandidateKeys: manifest.local && retainedKeys(true),
            localDelivery: manifest.local
              ? {
                origin: self,
                roomVersion: manifest.roomVersion,
                peer,
                incarnation: record.incarnation,
              }
              : undefined,
            delivery: !manifest.local && archiveConfig
              ? {
                origin: self,
                retired: manifest.retired,
                roomVersion: manifest.roomVersion,
                destinations: function readRetainedDestinations(event) {
                  return readBoundPduDelivery(
                    archiveConfig(),
                    store,
                    pairing,
                    self,
                    manifest,
                    event,
                  );
                },
              }
              : undefined,
            async authorize(senders) {
              return await db.tx(async function authorizeRetainedRoom(conn) {
                conn.admit(admission.nativeCheck);
                await admission.assertSelected(conn);
                for (const sender of new Set(senders)) {
                  const [selected] = await conn.query(
                    'SELECT 1 FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
                    [peer, pairing, 'auth:' + sender],
                  );
                  requireSelectionReady(
                    !!selected,
                    'retained room awaits selected account participation',
                  );
                }
                const dropped = await roomProjectionRetired(conn, roomId);
                if (dropped) {
                  await requireRetainedRoomParents(
                    conn,
                    peer,
                    stream,
                    manifest.events,
                  );
                }
                return dropped;
              });
            },
          }, {
            self,
            keys: retainedKeys(false),
            admit: admission.nativeCheck,
            attempt,
          });
          return outcome && 'result' in outcome ? outcome : undefined;
        } catch (error) {
          if (error instanceof RetainedRoomDropped) {
            return {
              refusal: {
                disposition: 'terminal',
                receipt: { roomId, reason: error.message },
              },
            };
          }
          if (
            error instanceof SyntaxError ||
            error instanceof MatrixError &&
              (error.status === 400 || error.status === 403) ||
            error instanceof LinkError &&
              (error.code === 'LINK_BAD_RECORD' ||
                error.code === 'LINK_ENROLLMENT_REFUSED')
          ) {
            return {
              refusal: {
                disposition: 'refused',
                receipt: { roomId, reason: error.message },
              },
            };
          }
          throw error;
        }
      },
    });
  }

  private async quarantine(
    grant: Grant,
    manifest: ReplicaRoom,
    events: readonly Pdu[],
    admissions: Record<string, unknown>,
    scopeAdmit: CommitCheck,
  ) {
    const { context, incarnation } = grant.body.transcript.body;
    const facade = grant.body.transcript.body.key;
    const tenant = await roomAdmissionTenant(this.store, this.self);
    if (!tenant) {
      if (Object.keys(admissions).length) {
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'room admission awaits tenant authority',
          503,
        );
      }
      return { omitted: new Map<string, string>(), admit: scopeAdmit };
    }
    const fence = Object.keys(admissions).length
      ? roomAuthorityFence(tenant.path)
      : null;
    const admit = fence
      ? commitCheck(
        () => {
          scopeAdmit();
          fence();
        },
        scopeAdmit,
        fence,
      )
      : scopeAdmit;
    const ids = new Set(events.map((pdu) => String(pdu.event_id)));
    if (Object.keys(admissions).some((id) => !ids.has(id))) {
      throw new LinkError(
        'LINK_BAD_RECORD',
        'room admission has no original event',
        400,
      );
    }
    const applied = new Map<string, AppliedAdmission>();
    if (
      Object.keys(admissions).length &&
      (await this.store.rooms()).includes(manifest.roomId)
    ) {
      const room = await openRoom(this.store, manifest.roomId);
      await room.tx(async (tx) => {
        for (const id of Object.keys(admissions)) {
          const receipt = await tx.events.appliedAdmission(id);
          if (receipt) applied.set(id, receipt);
        }
      });
    }
    return await tenant.tx(async (conn) => {
      conn.admit(admit);
      const known = new Map(
        (await conn.query(
          'SELECT event_id,reason FROM roaming_room_quarantine WHERE room_id=?',
          [manifest.roomId],
        )).map(function retainedReason({ event_id, reason }) {
          return [String(event_id), String(reason)] as const;
        }),
      );
      const withheld = new Map<string, string>();
      const eligible = new Map<string, AppliedAdmission>();
      const authority = Object.keys(admissions).length
        ? await tenantAuthority(conn)
        : null;
      const [head] = authority
        ? await conn.query(
          'SELECT value FROM counters WHERE name=?',
          ['authority:home:' + authority.homeIncarnation],
        )
        : [];
      for (const pdu of events) {
        const id = String(pdu.event_id);
        if (known.has(id)) continue;
        const supplied = Object.hasOwn(admissions, id);
        const facadeAuthored = domainOf(pdu.sender) === this.self &&
          await facadeRoomAuthor(
            pdu,
            this.self,
            context.home,
            facade,
            () => Promise.resolve(manifest.roomVersion),
          );
        if (supplied && !facadeAuthored) {
          throw new LinkError(
            'LINK_BAD_RECORD',
            'room admission does not name facade event',
            400,
          );
        }
        if (!supplied) {
          if (facadeAuthored) {
            await rejectMissingRoomAdmission(
              conn,
              context.id,
              grant.body.revision,
              localpartOf(pdu.sender),
            );
          }
          continue;
        }
        const original = roomAdmissionOf(admissions[id]);
        const { event_id: _derived, ...hashed } = pdu;
        if (await contentHashOf(hashed) !== pdu.hashes?.sha256) {
          throw new LinkError(
            'LINK_BAD_RECORD',
            'room admission original content is invalid',
            400,
          );
        }
        const proof = canonicalJson(original);
        const prior = applied.get(id);
        if (prior && prior.proof !== proof) {
          throw new LinkError('LINK_DIVERGED', 'room admission changed', 409);
        }
        const reason = await roomBlockReason(
          conn,
          {
            pairing: context.id,
            grantRevision: grant.body.revision,
            localpart: localpartOf(pdu.sender),
            source: context.node,
            incarnation,
          },
          original,
          prior,
        );
        if (reason) {
          known.set(id, reason);
          withheld.set(id, reason);
        } else if (!prior && authority) {
          eligible.set(id, {
            proof,
            homeIncarnation: authority.homeIncarnation,
            homeSequence: Number(head?.value ?? 0),
          });
        }
      }
      const boundary = new Map(
        manifest.boundaries.map((entry) => [entry.eventId, entry]),
      );
      const openings = new Map(
        manifest.stays.map((
          { opening },
        ) => [opening.eventId, opening.createId]),
      );
      const steps = new Map(manifest.steps.map((step) => [step.eventId, step]));
      let changed: boolean;
      do {
        changed = false;
        for (const pdu of events) {
          const id = String(pdu.event_id);
          const before = boundary.get(id);
          const step = steps.get(id);
          if (
            !known.has(id) && !applied.has(id) && [
              ...(pdu.prev_events ?? []),
              ...(pdu.auth_events ?? []),
              ...(before?.state ?? []),
              ...(before?.authChain ?? []),
              ...(before?.base ? [before.base] : []),
              ...(step
                ? [step.stay, openings.get(step.stay), step.anchor]
                : []),
            ].some((parent) => parent != null && known.has(parent))
          ) {
            known.set(id, 'quarantined-dependency');
            withheld.set(id, 'quarantined-dependency');
            changed = true;
          }
        }
      } while (changed);
      for (const pdu of events) {
        const id = String(pdu.event_id), reason = withheld.get(id);
        if (reason) {
          await conn.execute(
            'INSERT INTO roaming_room_quarantine VALUES(?,?,?,?,?)',
            [
              manifest.roomId,
              id,
              reason,
              canonicalJson(pdu),
              Object.hasOwn(admissions, id)
                ? canonicalJson(admissions[id])
                : null,
            ],
          );
        }
      }
      return { omitted: known, admit, appliedAdmissions: eligible };
    });
  }
}
