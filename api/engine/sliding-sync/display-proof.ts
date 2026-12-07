import { theApp } from '#engine/app.ts';
import { ignoredSenders } from '#engine/client/ignored.ts';
import type { Viewer } from '#engine/client/render.ts';
import { captureErasureInputs } from '#engine/tenant/erasure.ts';
import { roomSource } from '#engine/store/projection-sources.ts';
import { getAll } from '#engine/store/watermark.ts';

export type DisplayProof = {
  roomRevision: string;
  projection: number;
  ignored: string;
  erasure: string;
};
type ProofFor = (id: string) => DisplayProof | undefined;
const noProof: ProofFor = () => undefined;

/** Observe the same owners as the normal renderer. A proof is valid only if
 * all their revisions bracket rendering (or still match at a skip decision).
 * Projection includes non-feed publication effects such as live redactions. */
export async function captureDisplayProof(
  viewer: Viewer,
  joined: string[],
): Promise<ProofFor> {
  // Proof acquisition is an optimization, not a prerequisite for delivery.
  // The normal renderer still owns its reads and their error handling.
  return await observeDisplayInputs(viewer, joined).catch(() => noProof);
}

async function observeDisplayInputs(
  viewer: Viewer,
  joined: string[],
): Promise<ProofFor> {
  const { store, server } = theApp();
  if (!joined.length) return noProof;
  const serverCut = store.serverRevision();
  if (serverCut === undefined) return noProof;
  const leases = joined.map((id) => store.roomLease(id));
  const [room, projections, erasure] = await Promise.all([
    store.revisionProbe('rooms', leases.map((lease) => lease.fileId)),
    getAll(server, leases.map((lease) => roomSource('room', lease))),
    captureErasureInputs(store, viewer.tenant.serverName),
  ]);
  if (erasure === undefined) return noProof;
  const ignored = JSON.stringify([...await ignoredSenders(viewer)].sort());
  const projection = new Map(leases.map((lease, i) => [lease.roomId, {
    fileId: lease.fileId,
    mark: projections[i],
  }]));
  return (id: string): DisplayProof | undefined => {
    const selected = projection.get(id);
    if (selected === undefined) return;
    const roomRevision = room(selected.fileId), mark = selected.mark;
    if (
      roomRevision === undefined || mark <= 0 ||
      store.serverRevision() !== serverCut || !erasure.stable()
    ) return;
    return { roomRevision, projection: mark, ignored, erasure: erasure.hash };
  };
}
