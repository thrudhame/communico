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

export class EgressOwner {
  constructor(
    private readonly db: Database,
    private readonly pairings: Pairings,
    private readonly dispatch: Dispatch,
    private readonly devicePublished: DevicePublicationCheck,
    private readonly homeOffline: (pairing: string) => boolean = () => false,
  ) {}

  private deviceDependency(edu: Record<string, unknown>) {
    if (edu.edu_type !== 'm.device_list_update') return null;
    const content = object(edu.content);
    const user = text(content.user_id), id = content.stream_id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
      diverged('invalid local device publication');
    }
    return {
      stream: user,
      ready: () => this.devicePublished(user, id),
    };
  }

  localDelivery() {
    return {
      dispatch: (candidate: Parameters<Dispatch>[0]) =>
        this.dispatchLocal(candidate),
      eduAdmission:
        ((edu) => this.deviceDependency(edu)) satisfies EduAdmission,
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
    if (
      record.source !== 'home' || record.incarnation !== pairing ||
      record.type !== 'egress' || record.version !== 1
    ) {
      throw new LinkError(
        'LINK_UNPAIRED',
        'egress does not match active home grant',
        403,
      );
    }
    return { pairing, revision: grant.body.revision };
  }

  private async check(conn: Conn, auth: { pairing: string; revision: number }) {
    if (
      !(await conn.query(
        "SELECT 1 FROM facade_pairings WHERE id=? AND state='paired' AND revision=?",
        [auth.pairing, auth.revision],
      )).length
    ) {
      throw new LinkError('LINK_UNPAIRED', 'egress grant changed', 403);
    }
  }

  /** Both home leases and local batches reserve the same durable destination.
   * A local sender is not another egress owner and cannot pass a pending lease. */
  private async reserve(
    envelope: EgressEnvelope,
    auth: { pairing: string; revision: number },
    local = false,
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
    let ready = true;
    if (prior?.result_json == null && Array.isArray(body.edus)) {
      for (const raw of body.edus) {
        const dependency = this.deviceDependency(object(raw));
        if (dependency && !await dependency.ready()) {
          ready = false;
          break;
        }
      }
    }
    const fence = crypto.randomUUID();
    const grant = await this.db.tx(async (conn) => {
      await this.check(conn, auth);
      const prior = await held(conn, envelope.destination, envelope.txnId);
      if (prior) {
        if (
          prior.body !== envelope.body || prior.mode !== envelope.mode ||
          prior.pairing !== auth.pairing
        ) {
          diverged('changed egress proposal');
        }
        if (ready || prior.result_json !== null) {
          return {
            fence: String(prior.fence),
            response: prior.result_json === null
              ? null
              : JSON.parse(String(prior.result_json)),
          };
        }
      }
      if (!ready) {
        // The sender may have frozen an inadmissible envelope before an
        // upgrade (or while its admission view changed). Only this owner can
        // establish that the exact ID was never granted. Keep all queue rows.
        if (local && !prior && await retireUngrantableBatch(conn, envelope)) {
          return null;
        }
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'egress awaits its public device snapshot',
          503,
        );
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
    return await this.deliver(
      envelope,
      auth,
      await this.reserve(envelope, auth, true),
    );
  }

  async apply(journal: Journal, stream: Stream): Promise<boolean> {
    const record = await journal.next('home', stream);
    if (!record) return false;
    const auth = await this.authorize(record);
    const payload = object(record.payload);
    const envelope = envelopeOf(payload);
    if (record.stream !== 'egress:' + envelope.destination) {
      diverged('wrong egress stream');
    }
    const check = (conn: Conn) => this.check(conn, auth);
    if (payload.kind === 'propose') {
      const grant = await this.reserve(envelope, auth);
      const response = await this.deliver(envelope, auth, grant);
      return journal.apply('home', stream, async (conn, next) => {
        if (next.hash !== record.hash) diverged('egress apply changed');
        await check(conn);
        return { fence: grant.fence, response };
      });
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

  private async finish(
    conn: Conn,
    envelope: EgressEnvelope,
    pairing: string,
    fence: string,
    response: unknown,
  ) {
    const prior = await held(conn, envelope.destination, envelope.txnId);
    if (
      !prior || prior.fence !== fence || prior.pairing !== pairing ||
      prior.body !== envelope.body || prior.mode !== envelope.mode
    ) diverged('egress completion has no matching dispatch fence');
    const encoded = canonicalJson(response);
    if (prior.result_json !== null) {
      if (prior.result_json !== encoded) diverged('changed egress result');
      return;
    }
    await conn.execute(
      'UPDATE facade_egress SET result_json=? WHERE destination=? AND txn_id=?',
      [encoded, envelope.destination, envelope.txnId],
    );
  }
}
