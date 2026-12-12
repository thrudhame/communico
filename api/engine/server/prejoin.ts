import type { Store } from '#engine/store/index.ts';
import type { Conn } from '#engine/store/db.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { domainOf, validEventUserId } from '#engine/ids.ts';
import type { Pdu } from '#engine/pdu.ts';
import { prejoinJobs, updatePrejoinJob } from './prejoin-jobs.ts';

// OOB protocol results belong to the same server transaction as their prejoin
// transition. They outlive the current display row and are not display authority.
export const MEMBERSHIP_OPERATIONS_SQL = `
CREATE TABLE membership_operations(operation TEXT PRIMARY KEY NOT NULL,room_id TEXT NOT NULL,input_hash TEXT NOT NULL,result_json TEXT NOT NULL);
`;

export async function readPrejoinReceipt(
  tx: Pick<Conn, 'query'>,
  operation: string,
) {
  const [row] = await tx.query(
    'SELECT room_id,input_hash,result_json FROM membership_operations WHERE operation=?',
    [operation],
  );
  return row && {
    operation,
    roomId: String(row.room_id),
    inputHash: String(row.input_hash),
    bytes: String(row.result_json),
  };
}

type PrejoinReceipt = NonNullable<
  Awaited<ReturnType<typeof readPrejoinReceipt>>
>;

/** Identity of a retry receipt, never evidence of display or room authority. */
export function inviteReceiptIdentity(receipt: PrejoinReceipt) {
  const key = JSON.parse(receipt.operation);
  const result = JSON.parse(receipt.bytes);
  const event = result?.event as Pdu | undefined;
  if (
    !Array.isArray(key) || key.length !== 4 || key[1] !== 'invite' ||
    typeof key[0] !== 'string' || key[2] !== receipt.roomId ||
    !receipt.roomId.startsWith('!') || typeof key[3] !== 'string' ||
    !key[3].startsWith('$') || !/^[a-f0-9]{64}$/.test(receipt.inputHash) ||
    canonicalJson(key) !== receipt.operation ||
    !event || event.type !== 'm.room.member' ||
    event.content?.membership !== 'invite' ||
    event.room_id !== receipt.roomId ||
    typeof event.sender !== 'string' || domainOf(event.sender) !== key[0] ||
    typeof event.state_key !== 'string' || !validEventUserId(event.state_key)
  ) return null;
  return { event, eventId: key[3] as string, userId: event.state_key };
}

/** Compare again at the native owner, without replacing a competing result. */
export async function restorePrejoinReceipt(
  conn: Conn,
  receipt: PrejoinReceipt,
) {
  const current = await readPrejoinReceipt(conn, receipt.operation);
  if (current) {
    return canonicalJson(current) === canonicalJson(receipt)
      ? 'known'
      : 'refused';
  }
  await savePrejoinResult(
    conn,
    receipt.operation,
    receipt.roomId,
    receipt.inputHash,
    JSON.parse(receipt.bytes),
  );
  return 'applied';
}

export async function prejoinResult(
  tx: Pick<Conn, 'query'>,
  operation: string,
  inputHash: string,
): Promise<Record<string, unknown> | null> {
  const row = await readPrejoinReceipt(tx, operation);
  if (!row) return null;
  if (row.inputHash !== inputHash) {
    throw new MatrixError(
      400,
      'M_BAD_JSON',
      'membership operation material changed',
    );
  }
  return JSON.parse(row.bytes);
}

export async function savePrejoinResult(
  tx: Conn,
  operation: string,
  roomId: string,
  inputHash: string,
  result: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const retained = await prejoinResult(tx, operation, inputHash);
  if (retained !== null) return retained;
  const encoded = canonicalJson(result);
  await tx.execute(
    'INSERT INTO membership_operations(operation,room_id,input_hash,result_json) VALUES(?,?,?,?)',
    [operation, roomId, inputHash, encoded],
  );
  return JSON.parse(encoded);
}

// The room publication and OOB membership share the event allocator. A later
// room publication wins, even before a post-join marker can clear the OOB row.
// All membership display/count consumers use this one selection contract.
export function visiblePrejoin(alias: string) {
  return `NOT EXISTS (SELECT 1 FROM memberships m WHERE m.room=${alias}.room_id AND m.user=${alias}.user_id AND m.seq>=${alias}.seq)`;
}

export function visibleRoomMembership(alias: string) {
  return `NOT EXISTS (SELECT 1 FROM prejoin_memberships p WHERE p.user_id=${alias}.user AND p.room_id=${alias}.room AND p.status NOT IN ('joined','attempting','failed-attempt') AND p.seq>${alias}.seq)`;
}

// A superseded durable intent can be cancelled, but an already dispatched leave
// must drain first. Process death ends the request; restart can cancel the row.
const leaving = new WeakMap<Store, Map<string, number>>();
export function prejoinLeaveActive(store: Store, room: string, user: string) {
  return (leaving.get(store)?.get(JSON.stringify([room, user])) ?? 0) > 0;
}
export function beginPrejoinLeave(store: Store, room: string, user: string) {
  let entries = leaving.get(store);
  if (!entries) leaving.set(store, entries = new Map());
  const key = JSON.stringify([room, user]);
  entries.set(key, (entries.get(key) ?? 0) + 1);
  return () => {
    const count = entries.get(key)!;
    if (count === 1) entries.delete(key);
    else entries.set(key, count - 1);
  };
}

export async function settleSupersededPrejoin(
  tx: Conn,
  room: string,
  user: string,
) {
  const [published] = await tx.query(
    'SELECT seq FROM memberships WHERE room=? AND user=?',
    [room, user],
  );
  if (!published) return;
  for (const job of await prejoinJobs(tx, { room, user })) {
    if (Number(published.seq) < job.work.seq) continue;
    await updatePrejoinJob(
      tx,
      job,
      { ...job.work, status: 'rejected' },
      true,
      false,
    );
  }
}
