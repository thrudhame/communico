// One immutable transaction owns each logical destination until a validated
// response commits. Offline retries change transport, never the fenced ID/body.
import { canonicalJson } from '#engine/canonical.ts';
import { sendVerdicts } from '#engine/federation/responses.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import {
  type Dispatch,
  type EduAdmission,
  recordSuccess,
  retireUngrantableBatch,
  UnattemptedBatch,
} from '#engine/server/delivery.ts';
import { type Journal } from './journal.ts';
import type { Pairings } from './pairing.ts';
import {
  activeRestoreAuthor,
  homeJournalSourceMatches,
} from './restore-author.ts';
import {
  EGRESS_NEVER_GRANTED_CAPABILITY,
  LinkError,
  type LinkRecord,
  object,
  type Stream,
  text,
} from './protocol.ts';

export const FACADE_EGRESS_SQL = `
CREATE TABLE facade_egress(destination TEXT NOT NULL,txn_id TEXT NOT NULL,body TEXT NOT NULL,mode TEXT NOT NULL,pairing TEXT NOT NULL,fence TEXT NOT NULL,result_json TEXT,PRIMARY KEY(destination,txn_id));
CREATE UNIQUE INDEX facade_egress_active ON facade_egress(destination) WHERE result_json IS NULL;
CREATE TABLE facade_egress_routes(destination TEXT PRIMARY KEY NOT NULL,peer TEXT NOT NULL,pairing TEXT NOT NULL);
`;

export const EGRESS_NEVER_GRANTED_SQL = `
CREATE TABLE facade_egress_never_granted(destination TEXT NOT NULL,txn_id TEXT NOT NULL,proposal_hash TEXT NOT NULL,subjects_json TEXT NOT NULL,PRIMARY KEY(destination,txn_id));
CREATE TABLE facade_egress_device_deferrals(destination TEXT NOT NULL,subject TEXT NOT NULL,retry_ms INTEGER NOT NULL,delay_ms INTEGER NOT NULL,PRIMARY KEY(destination,subject));
`;

export const neverGrantedId = (proposal: LinkRecord) =>
  refusalOperation(proposal.hash);

const refusalOperation = (hash: string) => 'egress:allow-never-granted:' + hash;

function permitsRefusal(record: LinkRecord, proposalHash: string): boolean {
  return record.type === EGRESS_NEVER_GRANTED_CAPABILITY.type &&
    record.version === EGRESS_NEVER_GRANTED_CAPABILITY.version &&
    record.previous === proposalHash &&
    record.operationId === refusalOperation(proposalHash);
}

export type EgressEnvelope = {
  destination: string;
  txnId: string;
  body: string;
  mode: 'direct' | 'facade';
};
export type DevicePublicationCheck = (
  user: string,
  streamId: number,
) => Promise<boolean>;
function diverged(message: string): never {
  throw new LinkError('LINK_DIVERGED', message);
}
function envelopeOf(raw: unknown): EgressEnvelope {
  const value = object(raw);
  if (value.mode !== 'direct' && value.mode !== 'facade') {
    diverged('invalid egress dispatcher');
  }
  return {
    destination: text(value.destination),
    txnId: text(value.txnId),
    body: text(value.body),
    mode: value.mode,
  };
}
function responseOf(raw: unknown) {
  return { pdus: sendVerdicts(raw) };
}

export function devicePublication(edu: Record<string, unknown>) {
  if (edu.edu_type !== 'm.device_list_update') return null;
  const content = object(edu.content);
  const user = text(content.user_id), id = content.stream_id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
    diverged('invalid local device publication');
  }
  return { user, id };
}
async function held(
  conn: Pick<Conn, 'query'>,
  destination: string,
  txnId: string,
) {
  return (await conn.query(
    'SELECT * FROM facade_egress WHERE destination=? AND txn_id=?',
    [destination, txnId],
  ))[0];
}

async function rejected(
  conn: Pick<Conn, 'query'>,
  { destination, txnId }: EgressEnvelope,
) {
  return (await conn.query(
    'SELECT proposal_hash,subjects_json FROM facade_egress_never_granted WHERE destination=? AND txn_id=?',
    [destination, txnId],
  ))[0];
}

export class EgressOwner {
  constructor(
    private readonly db: Database,
    private readonly pairings: Pairings,
    private readonly dispatch: Dispatch,
    private readonly devicePublished: DevicePublicationCheck,
    private readonly homeOffline: (pairing: string) => boolean = () => false,
  ) {}

  private deviceDependency(edu: Record<string, unknown>) {
    const dependency = devicePublication(edu);
    if (!dependency) return null;
    const { user, id } = dependency;
    return {
      stream: user,
      ready: () => this.devicePublished(user, id),
    };
  }

  localDelivery() {
    return {
      dispatch: (candidate: Parameters<Dispatch>[0]) =>
        this.dispatchLocal(candidate),
      selectEdus: () =>
        Promise.resolve({
          admission: ((edu) =>
            this.deviceDependency(edu)) satisfies EduAdmission,
        }),
      recovery: {
        destinations: () => this.outstandingDirect(),
        select: (destination: string) => this.directRetry(destination),
      },
    };
  }

  private async outstandingDirect(): Promise<string[]> {
    return (await this.db.query(
      "SELECT destination,pairing FROM facade_egress WHERE result_json IS NULL AND mode='direct'",
    )).filter((row) => this.homeOffline(String(row.pairing)))
      .map((row) => String(row.destination));
  }

  private async directRetry(destination: string) {
    const [row] = await this.db.query(
      "SELECT txn_id,body,pairing,fence FROM facade_egress WHERE destination=? AND result_json IS NULL AND mode='direct'",
      [destination],
    );
    // No exact body means no attempt, not authority to clear the lane.
    if (!row || typeof row.body !== 'string' || !row.body) return null;
    const pairing = text(row.pairing);
    if (!this.homeOffline(pairing)) return null;
    const grant = await this.pairings.active();
    if (grant.body.transcript.body.context.id !== pairing) return null;
    const auth = { pairing, revision: grant.body.revision };
    const envelope: EgressEnvelope = {
      destination,
      txnId: text(row.txn_id),
      body: row.body,
      mode: 'direct',
    };
    const fence = text(row.fence);
    return {
      id: envelope.txnId,
      run: async () => {
        const pending = await this.db.tx(async (conn) => {
          await this.check(conn, auth);
          return (await held(conn, destination, envelope.txnId))
            ?.result_json ===
            null;
        });
        if (pending && this.homeOffline(pairing)) {
          await this.dispatchAndFinish(envelope, auth, fence);
        }
      },
      // Network failures leave the existing journal fence intact; the
      // destination sender owns retry timing for this and all later work.
      failed: () => Promise.resolve(),
    };
  }

  private async authorize(record: LinkRecord) {
    const grant = await this.pairings.active();
    const pairing = grant.body.transcript.body.context.id;
    const restored = await activeRestoreAuthor(this.db, pairing);
    // The archive is evidence for recovery, not another runnable effect lane.
    if (
      restored && record.source === 'home' &&
      record.incarnation !== restored.body.incarnation
    ) return null;
    if (
      !await homeJournalSourceMatches(this.db, pairing, record) ||
      !((record.type === 'egress' && record.version === 1) ||
        permitsRefusal(record, record.previous))
    ) {
      throw new LinkError(
        'LINK_UNPAIRED',
        'egress does not match active home grant',
        403,
      );
    }
    return {
      pairing,
      revision: grant.body.revision,
      generation: record.incarnation,
    };
  }

  private async check(conn: Conn, auth: {
    pairing: string;
    revision: number;
    generation?: string;
  }) {
    if (
      !(await conn.query(
        "SELECT 1 FROM facade_pairings WHERE id=? AND state='paired' AND revision=?",
        [auth.pairing, auth.revision],
      )).length
    ) {
      throw new LinkError('LINK_UNPAIRED', 'egress grant changed', 403);
    }
    if (
      auth.generation && !await homeJournalSourceMatches(conn, auth.pairing, {
        source: 'home',
        incarnation: auth.generation,
      })
    ) diverged('egress restore generation changed');
  }

  /** Both home leases and local batches reserve the same durable destination.
   * A local sender is not another egress owner and cannot pass a pending lease. */
  private async reserve(
    envelope: EgressEnvelope,
    auth: { pairing: string; revision: number; generation?: string },
    local = false,
    proposal?: {
      hash: string;
      restoreRetry?: string;
      optedIn: () => Promise<boolean>;
    },
  ) {
    const body = object(JSON.parse(envelope.body));
    if (
      body.origin !==
        (await this.pairings.active()).body.transcript.body.context.server ||
      !Array.isArray(body.pdus) ||
      (body.edus !== undefined && !Array.isArray(body.edus))
    ) diverged('invalid frozen federation envelope');
    // A retained result is already public. New grants (including direct
    // dispatch from home) must not advertise beyond the facade's served view.
    // Check outside the server transaction: the public snapshot is tenant-owned.
    const prior = await held(this.db, envelope.destination, envelope.txnId);
    const blocked = new Set<string>();
    let allowRefusal = false;
    if (
      prior?.result_json == null && !(prior?.body && proposal?.restoreRetry) &&
      Array.isArray(body.edus) &&
      !await rejected(this.db, envelope)
    ) {
      for (const raw of body.edus) {
        const dependency = this.deviceDependency(object(raw));
        if (
          dependency && !blocked.has(dependency.stream) &&
          !await dependency.ready()
        ) {
          if (!blocked.size && !prior) {
            allowRefusal = await proposal?.optedIn() ?? false;
          }
          blocked.add(dependency.stream);
          if (!allowRefusal) break;
        }
      }
    }
    const fence = crypto.randomUUID();
    const grant = await this.db.tx(async (conn) => {
      await this.check(conn, auth);
      const refusal = await rejected(conn, envelope);
      if (refusal) {
        if (
          !proposal || (proposal.hash !== refusal.proposal_hash &&
            proposal.restoreRetry !== refusal.proposal_hash)
        ) {
          diverged('ID belongs to a never-granted egress proposal');
        }
        return {
          kind: 'never-granted',
          subjects: JSON.parse(String(refusal.subjects_json)),
        } as const;
      }
      const prior = await held(conn, envelope.destination, envelope.txnId);
      const awaitingArchive = prior?.body === '';
      if (prior && !awaitingArchive) {
        if (
          prior.body !== envelope.body || prior.mode !== envelope.mode ||
          prior.pairing !== auth.pairing
        ) {
          diverged('changed egress proposal');
        }
        if (!blocked.size || prior.result_json !== null) {
          return {
            fence: String(prior.fence),
            response: prior.result_json === null
              ? null
              : JSON.parse(String(prior.result_json)),
          };
        }
      }
      if (
        awaitingArchive && (!proposal?.restoreRetry ||
          prior.mode !== envelope.mode || prior.pairing !== auth.pairing)
      ) {
        diverged('changed egress proposal');
      }
      if ((!prior || awaitingArchive) && proposal?.restoreRetry) {
        const [archive] = await conn.query(
          "SELECT record_json FROM facade_records WHERE peer='home' AND direction='in' AND source='home' AND stream=? AND hash=?",
          ['egress:' + envelope.destination, proposal.restoreRetry],
        );
        const retained = archive
          ? object(object(JSON.parse(String(archive.record_json))).payload)
          : null;
        if (
          !retained || retained.kind !== 'propose' ||
          canonicalJson(envelopeOf(retained)) !== canonicalJson(envelope)
        ) {
          // The archive cannot prove the bytes. Persist the open lane without
          // copying a proposed body over that gap. Neither sender may pass it.
          await conn.execute(
            'INSERT INTO facade_egress VALUES(?,?,?,?,?,?,NULL) ON CONFLICT DO NOTHING',
            [
              envelope.destination,
              envelope.txnId,
              '',
              envelope.mode,
              auth.pairing,
              fence,
            ],
          );
          return { kind: 'missing-archive-envelope' } as const;
        }
      }
      if (blocked.size) {
        // The sender may have frozen an inadmissible envelope before an
        // upgrade (or while its admission view changed). Only this owner can
        // establish that the exact ID was never granted. Keep all queue rows.
        if (local && !prior && await retireUngrantableBatch(conn, envelope)) {
          return null;
        }
        if (proposal && allowRefusal && !prior) {
          const subjects = [...blocked].sort();
          await conn.execute(
            'INSERT INTO facade_egress_never_granted VALUES(?,?,?,?)',
            [
              envelope.destination,
              envelope.txnId,
              proposal.hash,
              JSON.stringify(subjects),
            ],
          );
          return { kind: 'never-granted', subjects } as const;
        }
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'egress awaits its public device snapshot',
          503,
        );
      }
      if (awaitingArchive) {
        // An empty slot fences the lane; it is not a grant. Promote only
        // after both archive identity and served device readiness are proven.
        await conn.execute(
          'UPDATE facade_egress SET body=? WHERE destination=? AND txn_id=?',
          [envelope.body, envelope.destination, envelope.txnId],
        );
        return { fence: String(prior.fence), response: null };
      }
      if (
        (await conn.query(
          'SELECT 1 FROM facade_egress WHERE destination=? AND result_json IS NULL',
          [envelope.destination],
        )).length
      ) {
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'destination has an unresolved transaction',
          503,
        );
      }
      await conn.execute(
        'INSERT INTO facade_egress(destination,txn_id,body,mode,pairing,fence) VALUES(?,?,?,?,?,?)',
        [
          envelope.destination,
          envelope.txnId,
          envelope.body,
          envelope.mode,
          auth.pairing,
          fence,
        ],
      );
      return { fence, response: null };
    });
    if (!grant) throw new UnattemptedBatch('egress requires a new selection');
    if ('kind' in grant && grant.kind === 'missing-archive-envelope') {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'destination fenced: exact pre-restore egress envelope absent',
        503,
      );
    }
    return grant;
  }

  private async deliver(
    envelope: EgressEnvelope,
    auth: { pairing: string; revision: number },
    grant: { fence: string; response: unknown },
  ) {
    if (grant.response !== null || envelope.mode !== 'facade') {
      return grant.response;
    }
    return await this.dispatchAndFinish(envelope, auth, grant.fence);
  }

  private async dispatchAndFinish(
    envelope: EgressEnvelope,
    auth: { pairing: string; revision: number },
    fence: string,
  ) {
    const response = responseOf(await this.dispatch(envelope));
    await this.db.tx(async (conn) => {
      await this.check(conn, auth);
      await this.finish(conn, envelope, auth.pairing, fence, response);
      // A direct retry has no local outbox ACK to record its wire verdict.
      if (envelope.mode === 'direct') {
        await recordSuccess(conn, envelope.destination);
      }
    });
    return response;
  }

  /** Ordinary local sender callback. Completion precedes local outbox ACK, so a
   * crash at that boundary reuses the saved response without another transport. */
  async dispatchLocal(candidate: Parameters<Dispatch>[0]): Promise<unknown> {
    const grant = await this.pairings.active();
    const auth = {
      pairing: grant.body.transcript.body.context.id,
      revision: grant.body.revision,
    };
    const envelope: EgressEnvelope = { ...candidate, mode: 'facade' };
    const reservation = await this.reserve(envelope, auth, true);
    if ('kind' in reservation) diverged('local egress received a home outcome');
    return await this.deliver(envelope, auth, reservation);
  }

  async apply(journal: Journal, stream: Stream): Promise<boolean> {
    const record = await journal.next('home', stream);
    if (!record) return false;
    const auth = await this.authorize(record);
    if (!auth) return false;
    const check = (conn: Conn) => this.check(conn, auth);
    if (permitsRefusal(record, record.previous)) {
      if (record.sequence < 2 || !stream.stream.startsWith('egress:')) {
        diverged('never-granted opt-in has no predecessor');
      }
      // The preceding proposal was already granted or durably rejected.
      // This authorization record itself never reserves or dispatches an ID.
      return journal.apply('home', stream, async (conn) => {
        await check(conn);
        return {};
      }, record);
    }
    const payload = object(record.payload);
    const envelope = envelopeOf(payload);
    if (record.stream !== 'egress:' + envelope.destination) {
      diverged('wrong egress stream');
    }
    if (
      payload.kind === 'restore-refusal' && auth.generation !== auth.pairing
    ) {
      const proposal = text(payload.proposal);
      if (!Array.isArray(payload.subjects)) diverged('invalid egress refusal');
      const subjects = payload.subjects.map(text);
      return await journal.apply('home', stream, async (conn, next) => {
        if (next.hash !== record.hash) diverged('egress apply changed');
        await check(conn);
        const prior = await rejected(conn, envelope);
        if (
          prior && (prior.proposal_hash !== proposal ||
            prior.subjects_json !== canonicalJson(subjects))
        ) {
          diverged('changed archived egress refusal');
        }
        if (await held(conn, envelope.destination, envelope.txnId)) {
          diverged('archived refusal conflicts with an egress grant');
        }
        if (!prior) {
          await conn.execute(
            'INSERT INTO facade_egress_never_granted VALUES(?,?,?,?)',
            [
              envelope.destination,
              envelope.txnId,
              proposal,
              canonicalJson(subjects),
            ],
          );
        }
        return { subjects };
      }, record);
    }
    if (payload.kind === 'restore-result' && auth.generation !== auth.pairing) {
      const response = responseOf(payload.response);
      return await journal.apply('home', stream, async (conn, next) => {
        if (next.hash !== record.hash) diverged('egress apply changed');
        await check(conn);
        await this.finishArchived(conn, envelope, auth.pairing, response);
        return { response };
      }, record);
    }
    if (payload.kind === 'propose') {
      // The optional successor opts this exact proposal in, including a v1
      // proposal already retained before upgrade. Without it, the v1 result
      // contract is unchanged. The owner's tombstone wins even if readiness
      // changes before the journal outcome is written or acknowledged.
      const grant = await this.reserve(envelope, auth, false, {
        hash: record.hash,
        restoreRetry:
          payload.restoreRetry === undefined || auth.generation === auth.pairing
            ? undefined
            : text(payload.restoreRetry),
        optedIn: async () => {
          const [successor] = (await journal.page(
            'home',
            'in',
            stream,
            record.sequence,
            { maxItems: 1, maxBytes: 1 },
          )).records;
          return !!successor && permitsRefusal(successor, record.hash);
        },
      });
      const result = 'kind' in grant ? grant : {
        fence: grant.fence,
        response: await this.deliver(envelope, auth, grant),
      };
      return journal.apply('home', stream, async (conn, next) => {
        if (next.hash !== record.hash) diverged('egress apply changed');
        await check(conn);
        return result;
      }, record);
    }
    if (payload.kind !== 'complete' || envelope.mode !== 'direct') {
      diverged('invalid egress completion');
    }
    const fence = text(payload.fence);
    const response = responseOf(payload.response);
    return journal.apply('home', stream, async (conn, next) => {
      if (next.hash !== record.hash) diverged('egress apply changed');
      await check(conn);
      await this.finish(conn, envelope, auth.pairing, fence, response);
      return { fence, response };
    });
  }

  /** The authenticated archive supplies both bytes and outcome. Unlike a
   * retry grant it needs no readiness check: nothing is put on the wire. */
  private async finishArchived(
    conn: Conn,
    envelope: EgressEnvelope,
    pairing: string,
    response: unknown,
  ) {
    if (await rejected(conn, envelope)) {
      diverged('archived result conflicts with a never-granted proposal');
    }
    const prior = await held(conn, envelope.destination, envelope.txnId);
    if (prior) {
      await this.finish(
        conn,
        envelope,
        pairing,
        text(prior.fence),
        response,
        'archive',
      );
      return;
    }
    await conn.execute('INSERT INTO facade_egress VALUES(?,?,?,?,?,?,?)', [
      envelope.destination,
      envelope.txnId,
      envelope.body,
      envelope.mode,
      pairing,
      crypto.randomUUID(),
      canonicalJson(response),
    ]);
  }

  private async finish(
    conn: Conn,
    envelope: EgressEnvelope,
    pairing: string,
    fence: string,
    response: unknown,
    evidence: 'dispatch' | 'archive' = 'dispatch',
  ) {
    const prior = await held(conn, envelope.destination, envelope.txnId);
    if (
      !prior || prior.fence !== fence || prior.pairing !== pairing ||
      prior.mode !== envelope.mode ||
      (prior.body !== envelope.body &&
        !(evidence === 'archive' && prior.body === '' &&
          prior.result_json === null))
    ) diverged('egress completion has no matching dispatch fence');
    const encoded = canonicalJson(response);
    if (prior.result_json !== null) {
      if (prior.result_json !== encoded) diverged('changed egress result');
      return;
    }
    await conn.execute(
      'UPDATE facade_egress SET body=?,result_json=? WHERE destination=? AND txn_id=?',
      [envelope.body, encoded, envelope.destination, envelope.txnId],
    );
  }
}
