import { LinkError } from '#engine/facade/protocol.ts';
import { Admission } from '#engine/store/admission.ts';
import type { CommitCheck } from '#engine/store/commit.ts';
import type { Conn } from '#engine/store/db.ts';

// The room and tenant each own their native commit. Only those commits (and
// initial room publication), not transaction bodies, share this authority.
class Fence {
  readonly commits = new Admission();
  revision = 0;
  readonly block: CommitCheck = Object.assign(() => {}, {
    permits: [{
      run: async <T>(commit: () => Promise<T>) =>
        (await this.commits.exclusive(async () => {
          const result = await commit();
          this.revision++;
          return result;
        })).value,
    }],
  });
}

const fences = new Map<string, WeakRef<Fence>>();
const collected = new FinalizationRegistry<string>((path) => {
  if (!fences.get(path)?.deref()) fences.delete(path);
});

function fenceOf(path: string) {
  let fence = fences.get(path)?.deref();
  if (!fence) {
    fence = new Fence();
    fences.set(path, new WeakRef(fence));
    collected.register(fence, path);
  }
  return fence;
}

export function roomAuthorityFence(path: string): CommitCheck {
  const fence = fenceOf(path), revision = fence.revision;
  return Object.assign(() => {
    if (revision !== fence.revision) {
      throw new LinkError('LINK_UNAVAILABLE', 'room authority changed', 503);
    }
  }, { permits: [fence.commits] });
}

export function orderRoomAuthorityBlock(conn: Conn) {
  conn.admit(fenceOf(conn.path).block);
}
