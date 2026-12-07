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
  projectedRooms(projectionIds: readonly string[]): RoomLease[];
  server: Readonly<{
    aliases: string;
    directory: string;
    visibility: string;
    memberships: string;
    prejoin: string;
    presence: string;
    presenceObservations: string;
    publicationDomain: string;
    facadeNode: string;
    pairings: string;
  }>;
  tenant: Readonly<{
    users: string;
    devices: string;
    accountSnapshots: string;
    accountData: string;
    media: string;
    mediaBacking: string;
  }>;
  linkPlacement(input: LinkPlacementInput): LinkPlacement;
}>;

type LinkPlacementInput = Readonly<{
  side: 'home' | 'facade';
  pairing: string;
  node: string;
  nodeIncarnation: string;
}>;

type Source = Readonly<{ source: string; incarnation: string }>;
type LinkPlacement = Readonly<{
  inbound: Source & Readonly<{ peer: string }>;
  outbound: Source;
}>;

function primaryLinkPlacement(input: LinkPlacementInput): LinkPlacement {
  const home = { source: 'home', incarnation: input.pairing };
  const facade = { source: input.node, incarnation: input.nodeIncarnation };
  return Object.freeze({
    inbound: Object.freeze(
      input.side === 'home'
        ? { peer: input.node, ...facade }
        : { peer: 'home', ...home },
    ),
    outbound: Object.freeze(input.side === 'home' ? home : facade),
  });
}

/** Decode the original on-disk locator. Unlike currentGeneration, this only
 * serves work already recorded against that physical source. */
export function storedRoomLease(roomId: string): RoomLease {
  return { roomId, fileId: roomId, projectionId: roomId };
}

function primaryRooms(fileIds: readonly string[]): string[] {
  return [...fileIds];
}

function primaryProjections(projectionIds: readonly string[]): RoomLease[] {
  return projectionIds.map(storedRoomLease);
}

const primary: Generation = Object.freeze({
  room: storedRoomLease,
  rooms: primaryRooms,
  projectedRooms: primaryProjections,
  // Trusted native read relations, not a database redirect. Keep writes and
  // exact retained receipts on their original owner/transaction.
  server: Object.freeze({
    aliases: 'aliases',
    directory: 'directory',
    visibility: 'visibility',
    memberships: 'memberships',
    prejoin: 'prejoin_memberships',
    presence: 'presence',
    presenceObservations: 'presence_observations',
    publicationDomain: 'publication_domain',
    facadeNode: 'facade_node',
    pairings: 'facade_pairings',
  }),
  tenant: Object.freeze({
    users: 'users',
    devices: 'devices',
    accountSnapshots: 'account_auth_snapshots',
    accountData: 'account_data',
    media: 'media',
    mediaBacking: 'media_backing',
  }),
  linkPlacement: primaryLinkPlacement,
});

/** The owning Store or native query context supplies the selection. Main has
 * only the original generation; no pairing or backup record can change it. */
export function currentGeneration(_owner: object): Generation {
  return primary;
}
