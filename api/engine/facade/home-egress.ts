// Home proposes exact frozen bytes through its initiated link. A retained
// dispatch/result loss can only retry that envelope, never select a new owner.
import { canonicalJson } from '#engine/canonical.ts';
import { sendVerdicts } from '#engine/federation/responses.ts';
import type { SenderDeps } from '#engine/federation/sender.ts';
import { splitId } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { workerFailure } from '#engine/request-diagnostics.ts';
import {
  type Conn,
  type Database,
  StoreConflictError,
} from '#engine/store/db.ts';
import { isStoragePressure } from '#engine/store/pressure.ts';
import {
  devicePublication,
  type EgressEnvelope,
  neverGrantedId,
} from './egress.ts';
import {
  type DeviceCutReset,
  type Dispatch,
  type EduAdmission,
  frozenBatch,
  pendingDeviceChanges,
  recordSuccess,
  retireUngrantableBatch,
  UnattemptedBatch,
} from '#engine/server/delivery.ts';
import { projectDeviceChangesThrough } from '#engine/server/project-tenant.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import type { StoreConfig } from '#engine/store/index.ts';
import { readBoundEgress } from '#engine/backup/home-archive.ts';
import {
  archivedEduCoverage,
  reconcileEduCoverage,
} from '#engine/server/restore-edu-coverage.ts';
import {
  custodyCut,
  custodyFact,
  pendingHomeCustody,
  publishCustodyCut,
  publishCustodySettlement,
} from './egress-custody.ts';
import type { Journal } from './journal.ts';
import type { Pairings } from './pairing.ts';
import {
  EGRESS_NEVER_GRANTED_CAPABILITY,
  LinkError,
  object,
  text,
} from './protocol.ts';

function pending(): never {
  throw new LinkError(
    'LINK_UNAVAILABLE',
    'egress awaits its destination owner',
    503,
  );
}
function responseOf(raw: unknown) {
  return { pdus: sendVerdicts(raw) };
}

type Route = { peer: string; pairing: string };
type Candidate = Parameters<Dispatch>[0];
type ReadArchiveEgress = (
  pairing: string,
  settling?: Candidate,
) => ReturnType<typeof readBoundEgress>;

function proposalPlacement({ peer, pairing }: Route, candidate: Candidate) {
  const identity = canonicalJson([candidate.destination, candidate.txnId]);
  const stream = {
    source: 'home',
    incarnation: pairing,
    stream: 'egress:' + candidate.destination,
  };
  return { peer, stream, identity, proposalId: 'egress:propose:' + identity };
}

function retainedEnvelope(candidate: Candidate, raw: unknown): EgressEnvelope {
  const saved = object(raw);
  if (
    saved.kind !== 'propose' || saved.destination !== candidate.destination ||
    saved.txnId !== candidate.txnId || saved.body !== candidate.body ||
    (saved.mode !== 'direct' && saved.mode !== 'facade')
  ) throw new LinkError('LINK_DIVERGED', 'changed home egress candidate');
  return { ...candidate, mode: saved.mode };
}

const RETIRED_UNRECOVERABLE = 'retired-unrecoverable';

async function settleRetiredRoute(
  conn: Conn,
  retired: Route,
  replacement: Route,
  envelope: EgressEnvelope,
) {
  if (
    !await publishCustodySettlement(
      conn,
      replacement.peer,
      replacement.pairing,
      retired.pairing,
      envelope,
    )
  ) return;
  await conn.execute(
    'UPDATE facade_egress_routes SET peer=?,pairing=? WHERE destination=? AND peer=? AND pairing=?',
    [
      replacement.peer,
      replacement.pairing,
      envelope.destination,
      retired.peer,
      retired.pairing,
    ],
  );
}

/** The bound archive can supply an original verdict without a replacement
 * proposal. The exact old fence and immutable envelope still own the receipt. */
async function retainArchiveVerdict(
  conn: Conn,
  retired: string,
  fact: { destination: string; txnId: string; body: string; mode: string },
  fence: string,
  result: string,
) {
  return await conn.execute(
    `INSERT INTO facade_egress(destination,txn_id,body,mode,pairing,fence,result_json)
     VALUES(?,?,?,?,?,?,?) ON CONFLICT(destination,txn_id) DO UPDATE SET result_json=excluded.result_json
     WHERE facade_egress.pairing=excluded.pairing AND facade_egress.mode=excluded.mode
       AND facade_egress.body=excluded.body AND facade_egress.fence=excluded.fence
       AND (facade_egress.result_json IS NULL OR facade_egress.result_json=excluded.result_json)`,
    [
      fact.destination,
      fact.txnId,
      fact.body,
      fact.mode,
      retired,
      fence,
      result,
    ],
  ) === 1;
}

/** Before the sender clears its frozen batch, classify its reliable EDUs
 * under the same transaction that settles the retired custody. */
async function settleSurvivingEduCoverage(
  conn: Conn,
  retired: Route,
  replacement: Route,
  envelope: Candidate,
) {
  // This is the exact envelope already frozen by the home sender.
  const origin = text(object(JSON.parse(envelope.body)).origin);
  const coverage = await archivedEduCoverage(
    conn,
    retired.pairing,
    origin,
    envelope,
  );
  await reconcileEduCoverage(
    conn,
    replacement.pairing,
    retired.pairing,
    origin,
    coverage,
    true,
  );
}

type PrepareDeviceReset = (
  pairing: string,
  user: string,
  ids: readonly number[],
  destination: string,
) => Promise<
  {
    streamId: number;
    replaced: number[];
    coveredSources: readonly string[];
  } | null
>;

export async function prepareHomeDeviceReset(
  store: Store,
  tenant: Tenant,
  user: string,
  ids: readonly number[],
  destination: string,
) {
  const { localpart, server } = splitId(user);
  if (!user.startsWith('@') || !localpart || server !== tenant.serverName) {
    return null;
  }
  const cut = await tenant.tx(function captureDeviceCut(tx) {
    return tx.e2ee.replacementDeviceCut(localpart, user, ids);
  });
  if (!cut) return null;
  // Project through the snapshot's capture before taking candidates; the
  // normal watermark prevents covered work from being enqueued after retirement.
  await projectDeviceChangesThrough(store, server, cut.through);
  const pending = await pendingDeviceChanges(
    await store.server(),
    user,
    destination,
  );
  const covered = new Set(
    await tenant.tx(function proveCoveredChanges(tx) {
      return tx.e2ee.deviceCutPublications(
        localpart,
        cut,
        pending.map(({ streamId }) => streamId),
      );
    }, { readOnly: true }),
  );
  const coveredSources = pending.filter(function coveredChange(change) {
    return covered.has(change.streamId);
  }).map(({ source }) => source);
  return { streamId: cut.streamId, replaced: cut.replaced, coveredSources };
}

function offeredPublications(edus: unknown) {
  const offered = new Map<string, Map<number, Record<string, unknown>[]>>();
  if (!Array.isArray(edus)) return offered;
  for (const raw of edus) {
    const edu = object(raw);
    const publication = devicePublication(edu);
    if (!publication) continue;
    const { user, id } = publication;
    let updates = offered.get(user);
    if (!updates) offered.set(user, updates = new Map());
    let payloads = updates.get(id);
    if (!payloads) updates.set(id, payloads = []);
    payloads.push(object(edu.content));
  }
  return offered;
}

async function prepareOptionalDeviceReset(
  prepare: PrepareDeviceReset,
  pairing: string,
  user: string,
  ids: readonly number[],
  destination: string,
) {
  try {
    return await prepare(pairing, user, ids, destination);
  } catch (error) {
    if (
      !(error instanceof MatrixError &&
        [404, 413, 503].includes(error.status)) &&
      !(error instanceof StoreConflictError) && !isStoragePressure(error)
    ) throw error;
    // A failed tenant transaction cannot transfer any source rows, but it need
    // not keep unrelated work frozen once this exact batch was never granted.
    workerFailure({
      owner: 'facade egress reset',
      server: splitId(user).server ?? '',
    }, error);
    return null;
  }
}

export class HomeEgress {
  constructor(
    private readonly db: Database,
    private readonly pairings: Pairings,
    private readonly journal: Journal,
    private readonly nodes: readonly string[],
    private readonly mode: EgressEnvelope['mode'],
    private readonly direct: Dispatch,
    private readonly changed: (peer: string) => void,
    private readonly supportsRefusal: (pairing: string) => boolean = () =>
      false,
    private readonly prepareDeviceReset?: PrepareDeviceReset,
    private readonly wakeDestination?: (destination: string) => void,
  ) {}

  async exportCustodyCut(
    config: StoreConfig,
    store: Store,
    peer: string,
    pairing: string,
    self: string,
  ) {
    if (
      (await this.db.query(
        'SELECT 1 FROM facade_egress_custody_cuts WHERE pairing=?',
        [pairing],
      )).length
    ) return;
    const bound = await readBoundEgress(config, store, pairing, self, true);
    if (!bound) return;
    const destinations = await this.db.tx(
      async function publishRetiredDestinations(conn) {
        const [authorized] = await conn.query(
          "SELECT 1 FROM facade_restore_bindings b JOIN facade_pairings p ON p.id=b.replacement AND p.side='home' AND p.state='paired' JOIN facade_pairings r ON r.id=b.retired AND r.side='home' AND r.state='revoked' WHERE b.replacement=? AND b.retired=? AND b.archive=? AND b.old_binding=?",
          [pairing, bound.retired, bound.archive, bound.oldBinding],
        );
        if (!authorized) pending();
        if (await custodyCut(conn, pairing)) return [];
        const pendingArchive = [];
        for (const row of bound.custody) {
          const fact = {
            destination: text(row.destination),
            txnId: text(row.txn_id),
            // A surviving fence can outlive its body. Publish the hold even
            // when there are no bytes from which to prove or retry a send.
            body: row.body === '' ? null : text(row.body),
            mode: text(row.mode),
          };
          if (
            fact.body && row.result_json !== null &&
            await retainArchiveVerdict(
              conn,
              bound.retired,
              { ...fact, body: fact.body },
              text(row.fence),
              text(row.result_json),
            )
          ) continue;
          if (
            !(await conn.query(
              'SELECT 1 FROM facade_egress WHERE destination=? AND txn_id=? AND body=? AND mode=? AND pairing=? AND result_json IS NOT NULL',
              [
                fact.destination,
                fact.txnId,
                fact.body,
                fact.mode,
                bound.retired,
              ],
            )).length
          ) {
            pendingArchive.push(fact);
          }
        }
        const home = await pendingHomeCustody(conn, bound.retired);
        await publishCustodyCut(
          conn,
          peer,
          pairing,
          bound.retired,
          home,
          pendingArchive,
        );
        const refreshed = await reconcileEduCoverage(
          conn,
          pairing,
          bound.retired,
          self,
          bound.coverage,
        );
        return [
          ...new Set([
            ...home,
            ...refreshed,
            ...pendingArchive.map((fact) => fact.destination),
          ]),
        ];
      },
    );
    for (const destination of destinations) this.wakeDestination?.(destination);
  }

  delivery(
    config: StoreConfig,
    store: Store,
    self: string,
  ): Pick<SenderDeps, 'recovery'> {
    const readArchive: ReadArchiveEgress = (pairing, settling) =>
      readBoundEgress(config, store, pairing, self, settling);
    return {
      recovery: {
        destinations: async () =>
          (await this.db.query(
            `SELECT DISTINCT entry.value AS destination FROM facade_restore_bindings b
              JOIN facade_pairings p ON p.id=b.replacement AND p.state='paired'
              JOIN facade_egress_custody_cuts c ON c.pairing=b.replacement
              JOIN json_each(c.destinations) entry`,
          )).map((row) => text(row.destination)),
        select: (destination) =>
          this.selectRetired(destination, self, readArchive),
      },
    };
  }

  private async selectRetired(
    destination: string,
    self: string,
    readArchive: ReadArchiveEgress,
  ) {
    const bindings = await this.db.query(
      `SELECT p.node,b.replacement,b.retired FROM facade_restore_bindings b
        JOIN facade_pairings p ON p.id=b.replacement AND p.state='paired' AND p.side='home'
        JOIN facade_pairings r ON r.id=b.retired AND r.state='revoked' AND r.side='home'`,
    );
    for (const row of bindings) {
      const replacement = {
        peer: text(row.node),
        pairing: text(row.replacement),
      };
      if (!this.nodes.includes(replacement.peer)) continue;
      const retired = { peer: replacement.peer, pairing: text(row.retired) };
      const cut = await custodyCut(this.db, replacement.pairing);
      const exact = cut?.archive.find((fact) =>
        fact.destination === destination
      );
      if (cut && !exact) continue;
      const bound = await readArchive(replacement.pairing);
      if (bound?.retired !== retired.pairing) pending();
      const saved = bound.custody.find((fact) =>
        fact.destination === destination &&
        (exact ? fact.txn_id === exact.txnId : fact.result_json === null)
      );
      if (!cut) {
        if (saved) return 'held' as const;
        continue;
      }
      if (!saved || !exact || exact.digest === null) return 'held' as const;
      const mode = text(saved.mode);
      if (mode !== 'facade' && mode !== 'direct') {
        throw new LinkError('LINK_DIVERGED', 'unknown retired egress mode');
      }
      const envelope: EgressEnvelope = {
        destination,
        txnId: exact.txnId,
        body: text(saved.body),
        mode,
      };
      if (canonicalJson(custodyFact(envelope)) !== canonicalJson(exact)) {
        throw new LinkError('LINK_DIVERGED', 'changed archived egress custody');
      }
      const proof = await readArchive(replacement.pairing, envelope);
      if (proof?.retired !== retired.pairing) pending();
      return this.archiveRetry(
        retired,
        replacement,
        envelope,
        text(saved.fence),
        saved.result_json === null ? null : text(saved.result_json),
        self,
        proof.coverage,
      );
    }
    return null;
  }

  private archiveRetry(
    retired: Route,
    replacement: Route,
    envelope: EgressEnvelope,
    fence: string,
    archivedVerdict: string | null,
    self: string,
    coverage: Parameters<typeof reconcileEduCoverage>[4],
  ) {
    return {
      id: envelope.txnId,
      run: async () => {
        try {
          await this.retryArchiveEnvelope(
            retired,
            replacement,
            envelope,
            fence,
            archivedVerdict,
            self,
            coverage,
          );
        } catch (error) {
          if (error instanceof LinkError && error.code === 'LINK_UNAVAILABLE') {
            return false as const;
          }
          throw error;
        }
      },
      failed: () => Promise.resolve(),
    };
  }

  private async retryArchiveEnvelope(
    retired: Route,
    replacement: Route,
    envelope: EgressEnvelope,
    fence: string,
    archivedVerdict: string | null,
    self: string,
    coverage: Parameters<typeof reconcileEduCoverage>[4],
  ) {
    const { destination, txnId, body, mode } = envelope;
    const { peer, stream, identity, proposalId } = proposalPlacement(
      retired,
      envelope,
    );
    const [receipt] = await this.db.query(
      'SELECT body,mode,pairing,fence,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
      [destination, txnId],
    );
    if (
      receipt &&
      (receipt.body !== body || receipt.mode !== mode ||
        receipt.pairing !== retired.pairing || receipt.fence !== fence)
    ) {
      throw new LinkError('LINK_DIVERGED', 'changed retired egress receipt');
    }
    const prior = await this.journal.outgoing(peer, stream, proposalId);
    if (
      prior && retainedEnvelope(envelope, prior.record.payload).mode !== mode
    ) {
      throw new LinkError('LINK_DIVERGED', 'changed retired egress mode');
    }
    const grant = prior &&
      await this.journal.result(peer, 'out', prior.record, prior.record);
    const definitive = prior && (
      (grant && object(grant.result).response != null) ||
      await this.journal.outgoing(peer, stream, 'egress:complete:' + identity)
    );
    const saved = receipt?.result_json ?? archivedVerdict;
    const response = responseOf(
      saved !== null
        ? JSON.parse(text(saved))
        : definitive
        ? await this.dispatchOnRoute(retired, envelope, mode)
        : await this.dispatchOnRoute(replacement, envelope, mode),
    );
    await this.db.tx(async function settleArchiveEnvelope(conn) {
      if (
        !await retainArchiveVerdict(
          conn,
          retired.pairing,
          envelope,
          fence,
          canonicalJson(response),
        )
      ) {
        throw new LinkError('LINK_DIVERGED', 'changed retired egress receipt');
      }
      await reconcileEduCoverage(
        conn,
        replacement.pairing,
        retired.pairing,
        self,
        coverage,
        saved === null && !definitive,
      );
      await settleRetiredRoute(conn, retired, replacement, envelope);
      await recordSuccess(conn, destination);
    });
    this.changed(replacement.peer);
  }

  async selectEdus(destination: string) {
    const now = Date.now();
    const rows = await this.db.query(
      'SELECT subject,retry_ms FROM facade_egress_device_deferrals WHERE destination=? AND retry_ms>? ORDER BY retry_ms',
      [destination, now],
    );
    if (!rows.length) return {};
    const deferred = new Set(rows.map((row) => String(row.subject)));
    const admission: EduAdmission = (edu) => {
      const publication = devicePublication(edu);
      return publication && deferred.has(publication.user)
        ? { stream: publication.user, ready: () => Promise.resolve(false) }
        : null;
    };
    return { admission, retryAt: Number(rows[0].retry_ms) };
  }

  private async retire(
    pairing: string,
    envelope: EgressEnvelope,
    raw: unknown,
    offered: ReturnType<typeof offeredPublications>,
    replacement?: Route,
  ): Promise<never> {
    if (!Array.isArray(raw) || !raw.length) {
      throw new LinkError(
        'LINK_DIVERGED',
        'empty never-granted egress outcome',
      );
    }
    const subjects = new Set(raw.map(text));
    if (
      subjects.size !== raw.length ||
      [...subjects].some((user) => !offered.has(user))
    ) {
      throw new LinkError(
        'LINK_DIVERGED',
        'never-granted outcome names a different device stream',
      );
    }
    const resets = await this.deviceResets(
      pairing,
      subjects,
      offered,
      envelope.destination,
    );
    await this.db.tx(async (conn) => {
      // The exact batch and the per-subject deferral move together. A crash
      // before this transaction merely replays the same retained result.
      if (!await retireUngrantableBatch(conn, envelope, resets)) return;
      const now = Date.now();
      for (const subject of subjects) {
        const [prior] = await conn.query(
          'SELECT delay_ms FROM facade_egress_device_deferrals WHERE destination=? AND subject=?',
          [envelope.destination, subject],
        );
        // Re-propose only at a bounded cadence when publication is stalled.
        // This is dependency scheduling, not a federation peer failure.
        const delay = Math.min(
          prior ? Number(prior.delay_ms) * 2 : 1000,
          300_000,
        );
        await conn.execute(
          'INSERT INTO facade_egress_device_deferrals VALUES(?,?,?,?) ON CONFLICT(destination,subject) DO UPDATE SET retry_ms=excluded.retry_ms,delay_ms=excluded.delay_ms',
          [envelope.destination, subject, now + delay, delay],
        );
      }
      if (replacement) {
        await publishCustodySettlement(
          conn,
          replacement.peer,
          replacement.pairing,
          pairing,
          envelope,
        );
      }
    });
    if (replacement) this.changed(replacement.peer);
    throw new UnattemptedBatch('egress requires a new selection');
  }

  private async deviceResets(
    pairing: string,
    subjects: Set<string>,
    offered: ReturnType<typeof offeredPublications>,
    destination: string,
  ): Promise<DeviceCutReset[]> {
    if (!this.prepareDeviceReset) return [];
    const resets: DeviceCutReset[] = [];
    for (const user of subjects) {
      const updates = offered.get(user)!;
      const cut = await prepareOptionalDeviceReset(
        this.prepareDeviceReset,
        pairing,
        user,
        [...updates.keys()],
        destination,
      );
      if (!cut) continue;
      resets.push({
        user,
        streamId: cut.streamId,
        coveredSources: cut.coveredSources,
        replaced: cut.replaced.flatMap(function offeredPayloads(id) {
          return updates.get(id) ?? [];
        }),
      });
    }
    return resets;
  }

  private async route(destination: string) {
    let held = (await this.db.query(
      'SELECT peer,pairing FROM facade_egress_routes WHERE destination=?',
      [destination],
    ))[0];
    if (!held) {
      const node = this.nodes[0];
      const peers = await this.pairings.status();
      const selected = peers.find((peer) =>
        peer.node === node && peer.state === 'paired'
      );
      if (!selected) pending();
      held = await this.db.tx(async (conn) => {
        await conn.execute(
          'INSERT INTO facade_egress_routes(destination,peer,pairing) VALUES(?,?,?) ON CONFLICT DO NOTHING',
          [destination, node, selected.id],
        );
        return (await conn.query(
          'SELECT peer,pairing FROM facade_egress_routes WHERE destination=?',
          [destination],
        ))[0];
      });
    }
    return { peer: text(held.peer), pairing: text(held.pairing) };
  }

  private async routeState(peer: string, pairing: string) {
    const binding = await this.pairings.connection(pairing);
    if (binding.context.node !== peer || !binding.grant) pending();
    if (binding.state === 'revoked') return 'retired';
    return this.nodes.includes(peer) && binding.state === 'paired'
      ? 'live'
      : 'unavailable';
  }

  async dispatch(candidate: Candidate): Promise<unknown> {
    const route = await this.route(candidate.destination);
    const [receipt] = await this.db.query(
      'SELECT body,mode,pairing,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
      [candidate.destination, candidate.txnId],
    );
    if (receipt) {
      if (receipt.body !== candidate.body) {
        throw new LinkError('LINK_DIVERGED', 'changed home egress candidate');
      }
      if (receipt.result_json !== null) {
        if (
          receipt.pairing === route.pairing &&
          await this.routeState(route.peer, route.pairing) === 'retired'
        ) {
          const replacement = await this.replacement(route);
          if (replacement) {
            await this.db.tx(async function settleKnownEnvelope(conn) {
              await settleSurvivingEduCoverage(
                conn,
                route,
                replacement,
                candidate,
              );
              await settleRetiredRoute(conn, route, replacement, {
                ...candidate,
                mode: text(receipt.mode) as EgressEnvelope['mode'],
              });
            });
            this.changed(replacement.peer);
          }
        }
        return responseOf(JSON.parse(text(receipt.result_json)));
      }
    }
    if (await this.routeState(route.peer, route.pairing) === 'retired') {
      const replacement = await this.replacement(route);
      if (replacement) {
        return await this.reconcileRetired(route, replacement, candidate);
      }
    }
    return await this.dispatchOnRoute(route, candidate, this.mode);
  }

  private async replacement(retired: Route): Promise<Route | null> {
    for (
      const { replacement } of await this.db.query(
        'SELECT replacement FROM facade_restore_bindings WHERE retired=?',
        [retired.pairing],
      )
    ) {
      const pairing = text(replacement);
      if (await this.routeState(retired.peer, pairing) === 'live') {
        return { peer: retired.peer, pairing };
      }
    }
    return null;
  }

  private async reconcileRetired(
    retired: Route,
    replacement: Route,
    candidate: Candidate,
  ) {
    const { destination, txnId, body } = candidate;
    const { peer, stream, identity, proposalId } = proposalPlacement(
      retired,
      candidate,
    );
    const prior = await this.journal.outgoing(peer, stream, proposalId);
    if (!prior) pending();
    const envelope = retainedEnvelope(candidate, prior.record.payload);
    const frozen = await frozenBatch(this.db, destination, true);
    if (frozen?.txnId !== txnId || frozen.body !== body) pending();

    const saved = (await this.db.query(
      'SELECT txn_id,body,mode,fence,pairing FROM facade_egress WHERE destination=? AND result_json IS NULL',
      [destination],
    )).shift();
    if (
      saved && (
        saved.txn_id !== txnId || saved.pairing !== retired.pairing ||
        saved.body !== body || saved.mode !== envelope.mode
      )
    ) pending();

    // Once reissued, old-lane ACKs can at most affect the retired journal.
    // The replacement's exact proposal/result (including a lost ACK) owns
    // completion of this retry, not a verdict racing in from the old lane.
    const accepted = !saved &&
      await this.journal.result(peer, 'out', prior.record, prior.record);
    const grant = accepted ? object(accepted.result) : null;
    if (grant?.kind === 'never-granted') {
      return await this.dispatchOnRoute(
        retired,
        candidate,
        envelope.mode,
        replacement,
      );
    }
    const completion = !saved &&
      await this.journal.outgoing(peer, stream, 'egress:complete:' + identity);
    const fence = saved
      ? text(saved.fence)
      : grant
      ? text(grant.fence)
      : RETIRED_UNRECOVERABLE;
    // The preexisting ordinary path checks the exact direct completion/fence,
    // also allowing a result saved at home before retirement but never ACKed.
    const definitive = completion || (grant && grant.response !== null)
      ? await this.dispatchOnRoute(retired, candidate, envelope.mode)
      : null;
    await this.db.tx(async function retainOldCustody(conn) {
      await conn.execute(
        'INSERT INTO facade_egress(destination,txn_id,body,mode,pairing,fence) VALUES(?,?,?,?,?,?) ON CONFLICT(destination,txn_id) DO NOTHING',
        [destination, txnId, body, envelope.mode, retired.pairing, fence],
      );
    });

    // Use the ordinary proposal/dispatch under the fresh grant. Its new
    // fence stays in its own journal and facade custody row.
    const response = responseOf(
      definitive ??
        await this.dispatchOnRoute(replacement, candidate, envelope.mode),
    );
    await this.db.tx(async function settleOldCustody(conn) {
      const updated = await conn.execute(
        'UPDATE facade_egress SET result_json=? WHERE destination=? AND txn_id=? AND body=? AND mode=? AND pairing=? AND fence=? AND (result_json IS NULL OR result_json=?)',
        [
          canonicalJson(response),
          destination,
          txnId,
          body,
          envelope.mode,
          retired.pairing,
          fence,
          canonicalJson(response),
        ],
      );
      if (updated !== 1) {
        throw new LinkError('LINK_DIVERGED', 'changed retired egress custody');
      }
      await settleSurvivingEduCoverage(conn, retired, replacement, envelope);
      await settleRetiredRoute(conn, retired, replacement, envelope);
    });
    this.changed(replacement.peer);
    return response;
  }

  private async dispatchOnRoute(
    route: Route,
    candidate: Candidate,
    selectedMode: EgressEnvelope['mode'],
    replacement?: Route,
  ): Promise<unknown> {
    const { pairing } = route;
    const { peer, stream, identity, proposalId } = proposalPlacement(
      route,
      candidate,
    );
    const prior = await this.journal.outgoing(peer, stream, proposalId);
    const envelope = prior
      ? retainedEnvelope(candidate, prior.record.payload)
      : { ...candidate, mode: selectedMode };
    const state = await this.routeState(peer, pairing);
    if (!prior && state !== 'live') pending();
    const proposal = prior?.record ?? await this.journal.append(peer, {
      ...stream,
      type: 'egress',
      version: 1,
      operationId: proposalId,
      payload: { kind: 'propose', ...envelope },
    });
    const accepted = await this.journal.result(peer, 'out', proposal, proposal);
    const subjects = offeredPublications(
      object(JSON.parse(envelope.body)).edus,
    );
    const optIn = neverGrantedId(proposal);
    if (
      state === 'live' && !accepted && subjects.size &&
      this.supportsRefusal(pairing)
    ) {
      await this.journal.append(peer, {
        ...stream,
        ...EGRESS_NEVER_GRANTED_CAPABILITY,
        operationId: optIn,
        payload: {},
      });
    }
    if (state === 'live') this.changed(peer);
    if (!accepted) pending();
    const grant = object(accepted.result);
    if (grant.kind === 'never-granted') {
      const marker = await this.journal.outgoing(peer, stream, optIn);
      if (marker?.record.previous !== proposal.hash) {
        throw new LinkError(
          'LINK_DIVERGED',
          'never-granted egress outcome without opt-in',
        );
      }
      await this.retire(
        pairing,
        envelope,
        grant.subjects,
        subjects,
        replacement,
      );
    }
    const fence = text(grant.fence);
    if (state === 'live' && subjects.size) {
      await this.db.tx(async (conn) => {
        for (const subject of subjects.keys()) {
          await conn.execute(
            'DELETE FROM facade_egress_device_deferrals WHERE destination=? AND subject=?',
            [envelope.destination, subject],
          );
        }
      });
    }
    if (grant.response !== null) return responseOf(grant.response);
    if (envelope.mode !== 'direct') {
      throw new LinkError(
        'LINK_DIVERGED',
        'facade dispatch has no completed response',
      );
    }
    const completionId = 'egress:complete:' + identity;
    let completed = await this.journal.outgoing(peer, stream, completionId);
    if (!completed) {
      if (await this.routeState(peer, pairing) !== 'live') pending();
      const response = responseOf(await this.direct(envelope));
      // Persist the HTTP verdict against the original grant's exact fence,
      // even if that grant retired while HTTP was in flight. This is the
      // original immutable completion, never an ACK in a successor stream.
      const record = await this.journal.append(peer, {
        ...stream,
        type: 'egress',
        version: 1,
        operationId: completionId,
        payload: { kind: 'complete', ...envelope, fence, response },
      });
      completed = { record, result: null };
      this.changed(peer);
    }
    const saved = object(completed.record.payload);
    if (
      saved.kind !== 'complete' || saved.mode !== envelope.mode ||
      saved.fence !== fence || saved.body !== candidate.body ||
      saved.txnId !== candidate.txnId ||
      saved.destination !== candidate.destination
    ) {
      throw new LinkError('LINK_DIVERGED', 'changed home egress completion');
    }
    const ack = await this.journal.result(
      peer,
      'out',
      completed.record,
      completed.record,
    );
    if (!ack) {
      if (await this.routeState(peer, pairing) === 'retired') {
        return responseOf(saved.response);
      }
      pending();
    }
    const result = object(ack.result);
    if (
      result.fence !== fence ||
      canonicalJson(responseOf(result.response)) !==
        canonicalJson(responseOf(saved.response))
    ) {
      throw new LinkError('LINK_DIVERGED', 'changed owner egress result');
    }
    return responseOf(result.response);
  }
}
