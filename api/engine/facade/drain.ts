// Home independently verifies the original admission and applies its children
// through normal domain owners. A journal ACK follows durable child completion,
// never the facade's PDU verdict or a copied room publication position.
import { Buffer } from 'node:buffer';
import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { eduEnvelope } from '#engine/federation/peer-json.ts';
import { decodeToDevice } from '#engine/federation/todevice.ts';
import { PermanentEduRefusal } from '#engine/federation/edus.ts';
import { openTenant } from '#engine/tenant/index.ts';
import { config } from '#engine/config.ts';
import type {
  ArchiveDeviceView,
  ArchivedIngressRouting,
  ToDeviceIngressReceipt,
} from '#engine/tenant/todevice-routing.ts';
import {
  absentTransactionRoom,
  dispatchTransactionEdu,
  receiveTransactionRoom,
  type TransactionDeps,
  transactionRooms,
} from '#engine/federation/transactions.ts';
import { openRoom } from '#engine/room/index.ts';
import { recoveryPack } from '#engine/room/recovery-pack.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import {
  ingressOperation,
  sameIngressRequest,
  verifyIngressRequest,
} from './mailbox.ts';
import type { Journal } from './journal.ts';
import type { Pairings } from './pairing.ts';
import {
  LinkError,
  object,
  RETAINED_INGRESS_CAPABILITY,
  type Stream,
  text,
} from './protocol.ts';
import type { ArchiveClaim, ReplayResult } from './restore-log.ts';

function retainedIngressOf(value: Record<string, unknown>) {
  const claim = object(value.claim);
  return {
    origin: text(value.origin),
    txnId: text(value.txnId),
    bytes: text(value.bytes),
    claim: {
      archive: text(claim.archive),
      retired: text(claim.retired),
      oldBinding: text(claim.oldBinding),
    },
  };
}

function retainedToDeviceLimit(
  index: number,
  type: string,
  error: PermanentEduRefusal,
) {
  if (error.errcode === 'M_TOO_LARGE') {
    return { index, kind: 'terminal', type, reason: error.message };
  }
}

export class HomeIngress {
  private static readonly flightOwners = new Map<
    string,
    Map<string, Promise<unknown>>
  >();
  private readonly inFlight: Map<string, Promise<unknown>>;

  constructor(
    private readonly db: Database,
    private readonly options: {
      peer: string;
      pairing: string;
      pairings: Pairings;
      transaction: TransactionDeps;
      toDevice?(
        origin: string,
        raw: unknown,
        receipt: ToDeviceIngressReceipt,
      ): Promise<unknown>;
      readRetainedIngress?(
        claim: ArchiveClaim,
        origin: string,
        txnId: string,
      ): Promise<string | null>;
      readRetainedDeviceView?(
        claim: ArchiveClaim,
        users: string[],
      ): Promise<ArchiveDeviceView>;
      readRetainedDeviceRouting?(
        claim: ArchiveClaim,
        origin: string,
        raw: unknown,
      ): Promise<ArchivedIngressRouting | null>;
      routeRetainedDevice?(
        origin: string,
        raw: unknown,
        view: ArchiveDeviceView,
        routing?: ArchivedIngressRouting,
      ): Promise<ToDeviceIngressReceipt>;
    },
  ) {
    let flights = HomeIngress.flightOwners.get(db.path);
    if (!flights) {
      flights = new Map<string, Promise<unknown>>();
      HomeIngress.flightOwners.set(db.path, flights);
    }
    this.inFlight = flights;
  }

  private async serialize<T>(
    origin: string,
    txnId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = origin + '\0' + txnId;
    const previous = this.inFlight.get(key) ?? Promise.resolve();
    const run = previous.then(work, work);
    const settled = run.then(() => undefined, () => undefined);
    this.inFlight.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.inFlight.get(key) === settled) this.inFlight.delete(key);
      if (
        this.inFlight.size === 0 &&
        HomeIngress.flightOwners.get(this.db.path) === this.inFlight
      ) HomeIngress.flightOwners.delete(this.db.path);
    }
  }

  async apply(journal: Journal, stream: Stream): Promise<boolean> {
    const { peer, pairing, pairings, transaction } = this.options;
    const record = await journal.next(peer, stream);
    if (!record) return false;
    const retained = record.version === RETAINED_INGRESS_CAPABILITY.version;
    if (
      record.type !== 'ingress' ||
      (!retained && ![1, 2, 3].includes(record.version))
    ) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'not an ingress obligation',
      );
    }
    const binding = await pairings.connection(pairing);
    if (
      binding.state !== 'paired' || !binding.grant ||
      record.source !== peer || binding.context.node !== peer ||
      record.incarnation !== binding.transcript?.body.incarnation
    ) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'ingress does not match the home grant',
        403,
      );
    }
    const revision = binding.grant.body.revision;
    const checkBinding = async (conn: Conn) => {
      const [row] = await conn.query(
        "SELECT state,revision FROM facade_pairings WHERE id=? AND side='home'",
        [pairing],
      );
      if (row?.state !== 'paired' || Number(row.revision) !== revision) {
        throw new LinkError('LINK_UNPAIRED', 'ingress grant changed', 403);
      }
    };
    const settle = (result: ReplayResult) =>
      journal.applyServerRecord(
        this.db,
        peer,
        record,
        async function finishRetainedIngress(conn) {
          await checkBinding(conn);
          return { result };
        },
      );
    let payload = object(record.payload);
    let original: ReturnType<typeof retainedIngressOf> | undefined;
    let originalPhase: string | undefined;
    if (retained) {
      if (payload.kind !== 'retained-ingress') {
        throw new LinkError(
          'LINK_BAD_RECORD',
          'not retained ingress evidence',
          400,
        );
      }
      original = retainedIngressOf(payload);
      if (stream.stream !== 'ingress:' + original.origin) {
        throw new LinkError('LINK_DIVERGED', 'retained ingress scope differs');
      }
      const bytes = await this.options.readRetainedIngress?.(
        original.claim,
        original.origin,
        original.txnId,
      );
      if (bytes !== original.bytes) {
        return await settle({
          disposition: 'refused',
          receipt: {
            reason: bytes == null
              ? 'archive acceptance is not bound or is absent'
              : 'archive acceptance bytes differ',
          },
        });
      }
      const row = JSON.parse(bytes);
      originalPhase = row.ingress_phase;
      payload = {
        kind: 'ingress',
        txnId: original.txnId,
        evidence: JSON.parse(row.evidence_json),
        rooms: row.children.filter((child: { kind: string }) =>
          child.kind === 'room'
        )
          .map((child: { result_json: string }) =>
            JSON.parse(child.result_json)
          ),
        edus: row.children.filter((child: { kind: string }) =>
          child.kind === 'edu'
        )
          .map((child: { result_json: string }) =>
            JSON.parse(child.result_json)
          ),
      };
    }
    if (payload.kind !== 'ingress' || !Array.isArray(payload.rooms)) {
      throw new LinkError('LINK_BAD_RECORD', 'invalid ingress obligation', 400);
    }
    if (
      !retained &&
      (record.version === 1
        ? payload.phase !== undefined
        : payload.phase !== 'f2')
    ) {
      throw new LinkError(
        'LINK_BAD_RECORD',
        'ingress phase differs from reader version',
        400,
      );
    }
    const phase = originalPhase === 'f1' || (!retained && record.version === 1)
      ? 'f1'
      : 'f2';
    const txnId = text(payload.txnId);
    const verified = await verifyIngressRequest(
      txnId,
      payload.evidence,
      transaction.self,
    );
    const { origin } = verified.evidence;
    if (
      stream.stream !== 'ingress:' + origin ||
      (original
        ? original.origin !== origin
        : record.operationId !== ingressOperation(origin, txnId))
    ) {
      throw new LinkError('LINK_DIVERGED', 'ingress identity diverged');
    }
    const requestedRooms = payload.rooms;
    return await this.serialize(origin, txnId, async () => {
      const rooms = transactionRooms(verified.transaction.pdus);
      const eduManifest = new Map<number, Record<string, unknown>>();
      if (record.version === 3 || retained) {
        if (
          !Array.isArray(payload.edus) ||
          (!retained &&
            payload.edus.length !== verified.transaction.edus.length)
        ) {
          throw new LinkError(
            'LINK_BAD_RECORD',
            'ingress EDU manifest mismatch',
            400,
          );
        }
        for (const raw of payload.edus) {
          const entry = object(raw);
          if (
            !Number.isSafeInteger(entry.index) || Number(entry.index) < 0 ||
            Number(entry.index) >= verified.transaction.edus.length ||
            eduManifest.has(Number(entry.index))
          ) {
            throw new LinkError(
              'LINK_BAD_RECORD',
              'ingress EDU index mismatch',
              400,
            );
          }
          if (
            !retained ||
            typeof entry.disposition === 'object' && entry.disposition !== null
          ) {
            eduManifest.set(Number(entry.index), object(entry.disposition));
          }
        }
      }
      const recovery = new Map(requestedRooms.map((raw) => {
        const room = object(raw);
        return [text(room.roomId), room] as const;
      }));
      if (
        recovery.size !== requestedRooms.length ||
        (!retained && recovery.size !== rooms.size) ||
        [...recovery.keys()].some((id) => !rooms.has(id))
      ) {
        throw new LinkError(
          'LINK_BAD_RECORD',
          'ingress room manifest mismatch',
          400,
        );
      }
      const prior = await this.db.tx(async (conn) => {
        await checkBinding(conn);
        await conn.execute(
          'INSERT OR IGNORE INTO facade_ingress_peers(origin,txn_id,peer,pairing,incarnation,revision,ingress_phase) VALUES(?,?,?,?,?,?,?)',
          [origin, txnId, peer, pairing, record.incarnation, revision, phase],
        );
        const [held] = await conn.query(
          'SELECT input_hash,evidence_json,ingress_phase,response_json,source FROM facade_ingress WHERE origin=? AND txn_id=?',
          [origin, txnId],
        );
        const sameRequest = held
          ? await sameIngressRequest(txnId, transaction.self, held, verified)
          : false;
        const siblingDuplicate = held && held.source !== peer && sameRequest;
        if (
          held &&
          (!sameRequest ||
            (held.source === peer && held.ingress_phase !== phase))
        ) {
          if (retained) {
            return {
              disposition: 'refused',
              receipt: { reason: 'original ingress request differs at home' },
            } as const;
          }
          throw new LinkError(
            'LINK_DIVERGED',
            'changed original ingress request',
          );
        }
        if (held?.response_json != null && (retained || siblingDuplicate)) {
          return {
            disposition: 'known',
            receipt: JSON.parse(String(held.response_json)),
          } as const;
        }
        if (!held) {
          const encoded = canonicalJson(verified.evidence);
          await conn.execute(
            'INSERT INTO facade_ingress(origin,txn_id,input_hash,evidence_json,bytes,pairing,revision,source,incarnation,ingress_phase) VALUES(?,?,?,?,?,?,?,?,?,?)',
            [
              origin,
              txnId,
              verified.inputHash,
              encoded,
              Buffer.byteLength(encoded),
              pairing,
              revision,
              peer,
              record.incarnation,
              phase,
            ],
          );
        }
      });
      if (prior) return await settle(prior);
      const child = async (
        kind: string,
        key: string,
        run: () => Promise<unknown>,
      ) => {
        const args = [origin, txnId, kind, key];
        const [held] = await this.db.query(
          'SELECT result_json FROM facade_ingress_children WHERE origin=? AND txn_id=? AND kind=? AND child_key=?',
          args,
        );
        if (held) return JSON.parse(String(held.result_json));
        const result = await run();
        return await this.db.tx(async (conn) => {
          await checkBinding(conn);
          await conn.execute(
            'INSERT OR IGNORE INTO facade_ingress_children(origin,txn_id,kind,child_key,result_json) VALUES(?,?,?,?,?)',
            [...args, canonicalJson(result)],
          );
          const [stored] = await conn.query(
            'SELECT result_json FROM facade_ingress_children WHERE origin=? AND txn_id=? AND kind=? AND child_key=?',
            args,
          );
          if (!stored) {
            throw new LinkError(
              'LINK_DIVERGED',
              'ingress child was not retained',
            );
          }
          return JSON.parse(String(stored.result_json));
        });
      };
      const roomResults: unknown[] = [],
        eduResults: unknown[] = [],
        failures: unknown[] = [];
      const roomJobs = [...rooms].map(async ([roomId, inputs]) => {
        try {
          roomResults.push(
            await child('room', roomId, async () => {
              const roomProof = recovery.get(roomId);
              if (roomProof?.recovery === null) {
                const result = await absentTransactionRoom(inputs);
                if (canonicalJson(result) !== canonicalJson(roomProof.result)) {
                  throw new LinkError(
                    'LINK_BAD_RECORD',
                    'invalid absent-room disposition',
                    400,
                  );
                }
                // The facade has no F1 invite authority. Its saved negative is
                // still truthful, while home must apply its own retained invite
                // transition through the same absent-room owner as direct S2S.
                return {
                  roomId,
                  result: await absentTransactionRoom(
                    inputs,
                    transaction.rescind
                      ? (pdu) => transaction.rescind!(roomId, pdu)
                      : undefined,
                  ),
                };
              }
              const scope = await this.db.tx(async (conn) => {
                await checkBinding(conn);
                const name = 'room:' + roomId;
                const [exported] = await conn.query(
                  'SELECT 1 FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
                  [peer, pairing, name],
                );
                if (exported || phase !== 'f2') return exported;
                // F2 can start a room on the facade under a selected-account
                // grant. Only the verified reverse bootstrap's completed journal
                // cut grants ingress, never mere room-file presence or receipt.
                const [imported] = await conn.query(
                  "SELECT p.record_json FROM facade_streams s JOIN facade_scopes v ON v.incarnation=? AND v.scope=s.stream CROSS JOIN facade_records r INDEXED BY facade_records_sequence ON r.peer=s.peer AND r.direction=s.direction AND r.source=s.source AND r.incarnation=s.incarnation AND r.stream=s.stream AND r.sequence=s.applied CROSS JOIN facade_record_payloads p ON p.id=r.id WHERE s.peer=? AND s.direction='in' AND s.source=? AND s.incarnation=? AND s.stream=? AND s.applied>0 AND s.received=s.applied AND s.received_hash=s.applied_hash AND v.ready=1 AND v.pending_hash IS NULL AND v.source_cut>0",
                  [pairing, peer, peer, record.incarnation, name],
                );
                if (!imported) return undefined;
                const applied = JSON.parse(String(imported.record_json));
                return applied.type === 'room-replica' && applied.version === 2
                  ? imported
                  : undefined;
              });
              if (!scope) {
                throw new MatrixError(
                  503,
                  'M_UNAVAILABLE',
                  'ingress room was not granted',
                );
              }
              await openRoom(transaction.store, roomId);
              const result = await receiveTransactionRoom(
                roomId,
                inputs,
                origin,
                {
                  ...transaction,
                  fetcher: roomProof
                    ? recoveryPack(
                      roomProof.recovery,
                      roomId,
                      transaction.fetcher,
                    )
                    : transaction.fetcher,
                },
                ingressOperation(origin, txnId) + ':home-room:' + roomId,
              );
              return { roomId, result };
            }),
          );
        } catch (error) {
          failures.push(error);
        }
      });
      const eduJob = (async () => {
        for (const [index, raw] of verified.transaction.edus.entries()) {
          try {
            eduResults.push(
              await child('edu', String(index), async () => {
                const { type, content } = eduEnvelope(raw);
                if (type === 'm.typing' || type === 'm.presence') {
                  return { index, kind: 'expired', type };
                }
                if (type === 'm.direct_to_device') {
                  let input;
                  try {
                    input = decodeToDevice(origin, transaction.self, content);
                  } catch (error) {
                    if (!(error instanceof PermanentEduRefusal)) throw error;
                    if (retained) {
                      const outcome = retainedToDeviceLimit(index, type, error);
                      if (outcome) return outcome;
                    }
                  }
                  if (input) {
                    const disposition = eduManifest.get(index);
                    const originalRouting = original && phase === 'f2'
                      ? await this.options.readRetainedDeviceRouting?.(
                        original.claim,
                        origin,
                        content,
                      )
                      : undefined;
                    if (originalRouting?.receipt.policy === 'routed') {
                      if (
                        disposition?.kind === 'routed' &&
                        canonicalJson(disposition.receipt) !==
                          canonicalJson(originalRouting.receipt)
                      ) {
                        throw new LinkError(
                          'LINK_DIVERGED',
                          'archived ingress child differs from native route',
                        );
                      }
                      if (
                        !this.options.readRetainedDeviceView ||
                        !this.options.routeRetainedDevice
                      ) {
                        throw new MatrixError(
                          503,
                          'M_UNAVAILABLE',
                          'ingress awaits retained device proof owner',
                        );
                      }
                      const users = [
                        ...new Set(input.messages.map((item) => item.user)),
                      ];
                      const view = await this.options.readRetainedDeviceView(
                        original!.claim,
                        users,
                      );
                      const receipt = await this.options.routeRetainedDevice(
                        origin,
                        content,
                        view,
                        originalRouting,
                      );
                      return { index, kind: 'processed', type, receipt };
                    }
                    if (
                      (record.version === 3 || retained) &&
                      disposition?.kind === 'routed'
                    ) {
                      if (!this.options.toDevice) {
                        throw new MatrixError(
                          503,
                          'M_UNAVAILABLE',
                          'to-device home owner unavailable',
                        );
                      }
                      await this.options.toDevice(
                        origin,
                        content,
                        object(disposition.receipt) as ToDeviceIngressReceipt,
                      );
                    } else {
                      if (
                        (record.version === 3 || retained && phase === 'f2') &&
                        disposition?.policy !== 'legacy' &&
                        originalRouting?.receipt.policy !== 'legacy'
                      ) {
                        if (
                          original && this.options.readRetainedDeviceView &&
                          this.options.routeRetainedDevice
                        ) {
                          const users = [
                            ...new Set(input.messages.map((item) => item.user)),
                          ];
                          const view = await this.options
                            .readRetainedDeviceView(
                              original.claim,
                              users,
                            );
                          const missing = users.filter((user) =>
                            view.get(user) == null
                          );
                          const receipt = await this.options
                            .routeRetainedDevice(
                              origin,
                              content,
                              view,
                            );
                          return missing.length
                            ? {
                              index,
                              kind: 'terminal',
                              type,
                              reason: 'no archived device view',
                              users: missing,
                              receipt,
                            }
                            : { index, kind: 'processed', type, receipt };
                        }
                        if (retained) {
                          throw new MatrixError(
                            503,
                            'M_UNAVAILABLE',
                            'ingress awaits retained device proof owner',
                          );
                        }
                        throw new LinkError(
                          'LINK_BAD_RECORD',
                          'missing frozen to-device disposition',
                          400,
                        );
                      }
                      const tenant = await openTenant(
                        transaction.store,
                        transaction.self,
                      );
                      await tenant.tx((tx) =>
                        tx.toDevice.receive(
                          origin,
                          input.id,
                          input.sender,
                          input.type,
                          transaction.self,
                          input.messages,
                          config().e2ee,
                          'legacy',
                        )
                      );
                    }
                    return { index, kind: 'processed', type };
                  }
                }
                await dispatchTransactionEdu(
                  origin,
                  raw,
                  transaction.edus,
                  phase === 'f2' &&
                    ['m.device_list_update', 'm.signing_key_update'].includes(
                      type,
                    ),
                );
                return { index, kind: 'processed', type };
              }),
            );
          } catch (error) {
            failures.push(error);
          }
        }
      })();
      await Promise.all([...roomJobs, eduJob]);
      if (failures.length) throw failures[0];
      roomResults.sort((a, b) =>
        canonicalJson(a).localeCompare(canonicalJson(b))
      );
      const result = {
        kind: 'ingress',
        origin,
        txnId,
        rooms: roomResults,
        edus: eduResults,
      };
      return await journal.apply(peer, stream, async (conn, current) => {
        await checkBinding(conn);
        if (current.hash !== record.hash) {
          throw new LinkError('LINK_DIVERGED', 'ingress completion raced');
        }
        await conn.execute(
          'UPDATE facade_ingress SET response_json=?,record_sequence=?,record_hash=? WHERE origin=? AND txn_id=?',
          [canonicalJson(result), record.sequence, record.hash, origin, txnId],
        );
        if (!retained) return result;
        const terminal = eduResults.some((outcome) =>
          object(outcome).kind === 'terminal'
        );
        return {
          disposition: terminal ? 'terminal' : 'applied',
          receipt: result,
        } satisfies ReplayResult;
      });
    });
  }
}
