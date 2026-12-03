// Home proposes exact frozen bytes through its initiated link. A retained
// dispatch/result loss can only retry that envelope, never select a new owner.
import { canonicalJson } from '#engine/canonical.ts';
import { sendVerdicts } from '#engine/federation/responses.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import {
  devicePublication,
  type EgressEnvelope,
  neverGrantedId,
} from './egress.ts';
import {
  type Dispatch,
  type EduAdmission,
  retireUngrantableBatch,
  UnattemptedBatch,
} from '#engine/server/delivery.ts';
import { appendRecord, type Journal } from './journal.ts';
import type { Pairings } from './pairing.ts';
import {
  EGRESS_NEVER_GRANTED_CAPABILITY,
  LinkError,
  type LinkRecord,
  object,
  recordOf,
  text,
} from './protocol.ts';
import { homeGeneration } from './restore-author.ts';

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

/** Move custody, not journal positions. Known responses are evidence, not
 * proposals. Only an unresolved owner envelope can request an exact retry. */
async function restoreCustody(
  conn: Conn,
  peer: string,
  pairing: string,
  incarnation: string,
  stream: string,
) {
  if (incarnation === pairing) return;
  const scope = 'egress-custody:' + stream;
  if (
    (await conn.query(
      'SELECT 1 FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
      [peer, incarnation, scope],
    )).length
  ) return;
  const predecessors = await conn.query(
    `SELECT record_json,result_json FROM facade_records
      WHERE peer=? AND direction='out' AND source='home' AND stream=?
      AND incarnation!=? AND (incarnation=? OR incarnation IN
        (SELECT incarnation FROM facade_restore_authors WHERE pairing=?))
      ORDER BY rowid`,
    [peer, stream, incarnation, pairing, pairing],
  );
  const transactions = new Map<string, {
    proposal?: LinkRecord;
    response?: unknown;
    refused?: unknown;
  }>();
  for (const row of predecessors) {
    const record = recordOf(JSON.parse(String(row.record_json)));
    if (record.type !== 'egress') continue;
    const payload = object(record.payload);
    const id = canonicalJson([text(payload.destination), text(payload.txnId)]);
    const held = transactions.get(id) ?? {};
    transactions.set(id, held);
    if (payload.kind === 'propose') {
      held.proposal ??= record;
      if (row.result_json !== null) {
        const result = object(JSON.parse(String(row.result_json)));
        if (result.kind === 'never-granted') held.refused = result.subjects;
        else if (result.response !== null) {
          held.response = responseOf(result.response);
        }
      }
    } else if (
      payload.kind === 'complete' || payload.kind === 'restore-result'
    ) {
      held.response = responseOf(payload.response);
    } else if (payload.kind === 'restore-refusal') {
      held.refused = payload.subjects;
    }
  }
  for (const [id, held] of transactions) {
    if (!held.proposal) continue;
    const payload = object(held.proposal.payload);
    await appendRecord(conn, peer, {
      source: 'home',
      incarnation,
      stream,
      type: 'egress',
      version: 1,
      operationId: held.response === undefined && held.refused === undefined
        ? held.proposal.operationId
        : 'egress:restore-result:' + id,
      payload: held.refused !== undefined
        ? {
          ...payload,
          kind: 'restore-refusal',
          subjects: held.refused,
          proposal: held.proposal.hash,
        }
        : held.response === undefined
        ? { ...payload, restoreRetry: held.proposal.hash }
        : { ...payload, kind: 'restore-result', response: held.response },
    });
  }
  await conn.execute(
    'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,0)',
    [peer, incarnation, scope],
  );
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
    envelope: EgressEnvelope,
    raw: unknown,
    offered: ReadonlySet<string>,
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
    await this.db.tx(async (conn) => {
      // The exact batch and the per-subject deferral move together. A crash
      // before this transaction merely replays the same retained result.
      if (!await retireUngrantableBatch(conn, envelope)) return;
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
    const peer = text(held.peer), pairing = text(held.pairing);
    const binding = await this.pairings.connection(pairing);
    if (
      !this.nodes.includes(peer) || binding.context.node !== peer ||
      binding.state !== 'paired' || !binding.grant
    ) pending();
    return { peer, pairing };
  }

  async recover(pairing: string, peer: string) {
    const routes = await this.db.query(
      'SELECT destination FROM facade_egress_routes WHERE peer=? AND pairing=?',
      [peer, pairing],
    );
    for (const route of routes) {
      await this.db.tx(async (conn) => {
        await restoreCustody(
          conn,
          peer,
          pairing,
          await homeGeneration(conn, pairing),
          'egress:' + text(route.destination),
        );
      });
    }
    if (routes.length) this.changed(peer);
  }

  async dispatch(candidate: Parameters<Dispatch>[0]): Promise<unknown> {
    const { peer, pairing } = await this.route(candidate.destination);
    const name = 'egress:' + candidate.destination;
    const stream = await this.db.tx(async (conn) => {
      const incarnation = await homeGeneration(conn, pairing);
      await restoreCustody(conn, peer, pairing, incarnation, name);
      return { source: 'home', incarnation, stream: name };
    });
    const append = (input: Parameters<Journal['append']>[1]) =>
      this.db.tx(async (conn) => {
        if (await homeGeneration(conn, pairing) !== stream.incarnation) {
          pending();
        }
        return await appendRecord(conn, peer, input);
      });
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
    const restored = await this.journal.outgoing(
      peer,
      stream,
      'egress:restore-result:' + identity,
    );
    if (restored) {
      const saved = object(restored.record.payload);
      if (saved.body !== candidate.body) {
        throw new LinkError(
          'LINK_DIVERGED',
          'changed restored egress candidate',
        );
      }
      this.changed(peer);
      if (restored.result === null) pending();
      if (saved.kind === 'restore-refusal') {
        const result = object(restored.result);
        if (canonicalJson(result.subjects) !== canonicalJson(saved.subjects)) {
          throw new LinkError(
            'LINK_DIVERGED',
            'changed restored egress refusal',
          );
        }
        const subjects = new Set<string>();
        const body = object(JSON.parse(envelope.body));
        if (Array.isArray(body.edus)) {
          for (const raw of body.edus) {
            const publication = devicePublication(object(raw));
            if (publication) subjects.add(publication.user);
          }
        }
        return await this.retire(envelope, result.subjects, subjects);
      }
      const result = responseOf(object(restored.result).response);
      if (canonicalJson(result) !== canonicalJson(responseOf(saved.response))) {
        throw new LinkError('LINK_DIVERGED', 'changed restored egress result');
      }
      return result;
    }
    const proposal = prior?.record ?? await append({
      ...stream,
      type: 'egress',
      version: 1,
      operationId: proposalId,
      payload: { kind: 'propose', ...envelope },
    });
    const accepted = await this.journal.result(peer, 'out', proposal, proposal);
    const body = object(JSON.parse(envelope.body));
    const subjects = new Set<string>();
    if (Array.isArray(body.edus)) {
      for (const raw of body.edus) {
        const publication = devicePublication(object(raw));
        if (publication) subjects.add(publication.user);
      }
    }
    const optIn = neverGrantedId(proposal);
    if (
      !accepted && subjects.size && !savedProposal?.restoreRetry &&
      this.supportsRefusal(pairing)
    ) {
      await append({
        ...stream,
        ...EGRESS_NEVER_GRANTED_CAPABILITY,
        operationId: optIn,
        payload: {},
      });
    }
    this.changed(peer);
    if (!accepted) pending();
    const grant = object(accepted.result);
    if (grant.kind === 'never-granted') {
      const marker = await this.journal.outgoing(peer, stream, optIn);
      if (
        marker?.record.previous !== proposal.hash &&
        !savedProposal?.restoreRetry
      ) {
        throw new LinkError(
          'LINK_DIVERGED',
          'never-granted egress outcome without opt-in',
        );
      }
      await this.retire(envelope, grant.subjects, subjects);
    }
    const fence = text(grant.fence);
    if (subjects.size) {
      await this.db.tx(async (conn) => {
        for (const subject of subjects) {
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
      const response = responseOf(await this.direct(candidate));
      const record = await append({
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
    if (!ack) pending();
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
