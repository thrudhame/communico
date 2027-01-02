import type { RoomAdmissionScope } from './admission.ts';
import type { PeerKeySnapshot } from './keys.ts';

export type Publication = {
  revision: number;
  home: PeerKeySnapshot;
  peers: readonly PeerKeySnapshot[];
  rooms: readonly RoomAdmissionScope[];
  routes: { server: string; host: string }[];
};
