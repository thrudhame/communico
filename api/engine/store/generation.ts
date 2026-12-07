// Native owners resolve the ordinary view here. Historical work keeps the
// lease or placement with which it was enrolled instead of resolving again.
export type RoomLease = Readonly<{
  roomId: string;
  fileId: string;
  projectionId: string;
}>;

type Generation = Readonly<{
  room(roomId: string): RoomLease;
  rooms(fileIds: readonly string[]): string[];
}>;

function primaryRoom(roomId: string): RoomLease {
  return { roomId, fileId: roomId, projectionId: roomId };
}

function primaryRooms(fileIds: readonly string[]): string[] {
  return [...fileIds];
}

const primary: Generation = Object.freeze({
  room: primaryRoom,
  rooms: primaryRooms,
});

/** The owning Store or native query context supplies the selection. Main has
 * only the original generation; no pairing or backup record can change it. */
export function currentGeneration(_owner: object): Generation {
  return primary;
}
