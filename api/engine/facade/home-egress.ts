// Home proposes exact frozen bytes through its initiated link. A retained
// dispatch/result loss can only retry that envelope, never select a new owner.
import { canonicalJson } from '#engine/canonical.ts';
import { sendVerdicts } from '#engine/federation/responses.ts';
import { splitId } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { workerFailure } from '#engine/request-diagnostics.ts';
import { type Database, StoreConflictError } from '#engine/store/db.ts';
import { isStoragePressure } from '#engine/store/pressure.ts';
import {
  devicePublication,
  type EgressEnvelope,
  neverGrantedId,
} from './egress.ts';
import { notifyExportChange } from './export-wakes.ts';
import {
  type DeviceCutReset,
  type Dispatch,
  type EduAdmission,
  pendingDeviceChanges,
  retireUngrantableBatch,
  UnattemptedBatch,
} from '#engine/server/delivery.ts';
import { projectDeviceChangesThrough } from '#engine/server/project-tenant.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import type { Journal } from './journal.ts';
import type { Pairings } from './pairing.ts';
import {
  EGRESS_NEVER_GRANTED_CAPABILITY,
  LinkError,
  object,
  type Stream,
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
    private readonly changed: (
      peer: string,
      streams: readonly Stream[],
    ) => void,
    private readonly supportsRefusal: (pairing: string) => boolean = () =>
      false,
    private readonly prepareDeviceReset?: PrepareDeviceReset,
  ) {}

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
    });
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

  async dispatch(candidate: Parameters<Dispatch>[0]): Promise<unknown> {
    const { peer, pairing } = await this.route(candidate.destination);
    const stream = {
      source: 'home',
      incarnation: pairing,
      stream: 'egress:' + candidate.destination,
    };
    const identity = canonicalJson([candidate.destination, candidate.txnId]);
    const proposalId = 'egress:propose:' + identity;
    const prior = await this.journal.outgoing(peer, stream, proposalId);
    const savedProposal = prior ? object(prior.record.payload) : null;
    const mode = savedProposal ? savedProposal.mode : this.mode;
    if (mode !== 'direct' && mode !== 'facade') {
      throw new LinkError('LINK_DIVERGED', 'invalid retained egress mode');
    }
    const envelope: EgressEnvelope = { ...candidate, mode };
    if (
      savedProposal &&
      (savedProposal.destination !== candidate.destination ||
        savedProposal.txnId !== candidate.txnId ||
        savedProposal.body !== candidate.body ||
        savedProposal.kind !== 'propose')
    ) {
      throw new LinkError('LINK_DIVERGED', 'changed home egress candidate');
    }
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
    const published = prior ? [] : [proposal];
    if (
      state === 'live' && !accepted && subjects.size &&
      this.supportsRefusal(pairing)
    ) {
      published.push(
        await this.journal.append(peer, {
          ...stream,
          ...EGRESS_NEVER_GRANTED_CAPABILITY,
          operationId: optIn,
          payload: {},
        }),
      );
    }
    const wake = this.changed.bind(undefined, peer);
    notifyExportChange(published, wake);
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
      await this.retire(pairing, envelope, grant.subjects, subjects);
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
      notifyExportChange(record, wake);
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
