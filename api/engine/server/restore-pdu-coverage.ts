import { eventIdFor } from '#engine/eventid.ts';
import type { Conn } from '#engine/store/db.ts';

export type RetainedPduDelivery = {
  origin: string;
  retired: string;
  roomVersion: string;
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
  retained: RetainedPduDelivery,
): Promise<string[]> {
  const uncovered: string[] = [];
  for (const destination of destinations) {
    const [ordinary] = await tx.query(
      'SELECT 1 FROM outbox WHERE room=? AND event=? AND destination=?',
      [room, event, destination],
    );
    if (ordinary) continue;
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
