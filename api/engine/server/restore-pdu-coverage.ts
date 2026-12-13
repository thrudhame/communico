import { eventIdFor } from '#engine/eventid.ts';
import type { Conn } from '#engine/store/db.ts';
import type { Pdu } from '#engine/pdu.ts';
import { transactionPdu } from '#engine/federation-envelope.ts';
import { canonicalJson } from '#engine/canonical.ts';
import type { DispatchEnvelope } from './delivery.ts';

export type RetainedPduDelivery = {
  origin: string;
  retired: string;
  roomVersion: string;
};

export type LocalPduDelivery = Omit<RetainedPduDelivery, 'retired'> & {
  peer: string;
  incarnation: string;
};

/** The frozen envelope owns the wire IDs even after its outbox mapping is
 * gone. Room/outbox positions are local and cannot identify a delivered PDU. */
export async function coversPdu(
  body: string,
  origin: string,
  event: string,
  roomVersion: string,
): Promise<boolean> {
  if (!body) return false;
  const parsed = JSON.parse(body);
  if (parsed.origin !== origin || !Array.isArray(parsed.pdus)) return false;
  for (const pdu of parsed.pdus) {
    if (await eventIdFor(pdu, roomVersion) === event) return true;
  }
  return false;
}

/** Recheck at projection: a home-native obligation may have appeared or
 * completed while the room owner verified the archive. A retired frozen
 * envelope with custody still owns delivery through the ordinary sender. */
export async function uncoveredPduDestinations(
  tx: Conn,
  room: string,
  event: string,
  destinations: readonly string[],
  retained: RetainedPduDelivery | LocalPduDelivery,
): Promise<string[]> {
  const uncovered: string[] = [];
  for (const destination of destinations) {
    const [ordinary] = await tx.query(
      'SELECT 1 FROM outbox WHERE room=? AND event=? AND destination=?',
      [room, event, destination],
    );
    if (ordinary) continue;
    if ('incarnation' in retained) {
      if (!await localPduDelivered(tx, destination, event, retained)) {
        uncovered.push(destination);
      }
      continue;
    }
    const custody = await tx.query(
      "SELECT body FROM facade_egress WHERE pairing=? AND destination=? AND body<>''",
      [retained.retired, destination],
    );
    let covered = false;
    for (const row of custody) {
      if (
        await coversPdu(
          String(row.body),
          retained.origin,
          event,
          retained.roomVersion,
        )
      ) {
        covered = true;
        break;
      }
    }
    if (!covered) uncovered.push(destination);
  }
  return uncovered;
}

async function localPduDelivered(
  tx: Conn,
  destination: string,
  event: string,
  { origin, peer, incarnation, roomVersion }: LocalPduDelivery,
) {
  const receipts = await tx.query(
    `SELECT json_extract(p.record_json,'$.payload.custody.body') AS body
     FROM facade_records r JOIN facade_record_payloads p ON p.id=r.id
     JOIN json_each(p.result_json,'$.receipt.pdus') v
     WHERE r.peer=? AND r.direction='in' AND r.source=? AND r.incarnation=? AND r.stream=?
       AND json_extract(p.result_json,'$.disposition') IN ('known','applied')
       AND json_extract(p.result_json,'$.receipt.status')=200
       AND v.key=? AND v.type='object' AND json_type(v.value,'$.error') IS NULL`,
    [peer, peer, incarnation, 'retained-egress:' + destination, event],
  );
  for (const { body } of receipts) {
    if (
      typeof body === 'string' &&
      await coversPdu(body, origin, event, roomVersion)
    ) {
      return true;
    }
  }
  return false;
}

/** If projection got there first, settle its obligation in the same server
 * transaction as the exact local receipt, before releasing the lane. */
export async function settleLocalPduDelivery(
  tx: Conn,
  peer: string,
  incarnation: string,
  envelope: DispatchEnvelope,
  pdus: Record<string, { error?: string }>,
) {
  for (const [event, result] of Object.entries(pdus)) {
    if (result.error !== undefined) continue;
    const rows = await tx.query(
      `SELECT DISTINCT o.room, p.record_json FROM outbox o
       JOIN facade_records r ON r.stream='room:'||o.room AND r.operation_id='restore-log:room:'||o.room||':'||o.event
       JOIN facade_record_payloads p ON p.id=r.id
       WHERE o.destination=? AND o.event=? AND o.state='pending'
         AND r.peer=? AND r.direction='in' AND r.source=? AND r.incarnation=?`,
      [envelope.destination, event, peer, peer, incarnation],
    );
    const body = JSON.parse(envelope.body);
    for (const { room, record_json } of rows) {
      const { payload } = JSON.parse(String(record_json));
      if (!payload.restore?.local || !Array.isArray(payload.bytes)) continue;
      for (const bytes of payload.bytes) {
        const pdu = JSON.parse(bytes) as Pdu;
        if (
          pdu.event_id !== event ||
          !body.pdus.some(function exactPdu(raw: unknown) {
            return canonicalJson(raw) === canonicalJson(transactionPdu(pdu));
          })
        ) continue;
        await tx.execute(
          "UPDATE outbox SET state='sent' WHERE room=? AND event=? AND destination=? AND state='pending'",
          [room, event, envelope.destination],
        );
      }
    }
  }
}
