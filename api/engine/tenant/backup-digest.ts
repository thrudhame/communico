import { createHash } from 'node:crypto';
import type { Conn } from '#engine/store/db.ts';
import { registerJson } from '#engine/facade/registers.ts';

export const BACKUP_DIGEST_SQL = `
ALTER TABLE backup_versions ADD COLUMN digest_root TEXT;
ALTER TABLE backup_versions ADD COLUMN key_digest TEXT;
CREATE TABLE backup_digest_nodes(
  localpart TEXT NOT NULL, version_no INTEGER NOT NULL, id TEXT NOT NULL,
  leaf TEXT NOT NULL, left_id TEXT, right_id TEXT, digest TEXT NOT NULL,
  PRIMARY KEY(localpart,version_no,id)
);
`;

export function backupHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export const EMPTY_KEY_DIGEST = backupHash(['backup-empty']);

type Node = {
  id: string;
  leaf: string;
  left_id: string | null;
  right_id: string | null;
  digest: string;
};

// An ordered Merkle treap. Both the sort key and priority are derived from
// the room/session ID, so insertion/deletion order does not change the root.
// Update work visits only the search/rotation path, not other session rows.
class BackupDigest {
  constructor(
    private readonly conn: Conn,
    private readonly scope: readonly [string, number],
  ) {}

  async node(id: string | null): Promise<Node | null> {
    if (id === null) return null;
    const [row] = await this.conn.query(
      'SELECT id,leaf,left_id,right_id,digest FROM backup_digest_nodes WHERE localpart=? AND version_no=? AND id=?',
      [...this.scope, id],
    );
    if (!row) throw new Error('backup digest path unavailable');
    return row as Node;
  }

  private above(a: Node, b: Node) {
    const x = backupHash(['backup-priority', a.id]);
    const y = backupHash(['backup-priority', b.id]);
    return x < y || (x === y && a.id < b.id);
  }

  private async set(node: Node, left: Node | null, right: Node | null) {
    const next: Node = {
      ...node,
      left_id: left?.id ?? null,
      right_id: right?.id ?? null,
      digest: backupHash([
        'backup-node',
        left?.digest,
        node.leaf,
        right?.digest,
      ]),
    };
    await this.conn.execute(
      'INSERT INTO backup_digest_nodes (localpart,version_no,id,leaf,left_id,right_id,digest) VALUES(?,?,?,?,?,?,?) ON CONFLICT(localpart,version_no,id) DO UPDATE SET leaf=excluded.leaf,left_id=excluded.left_id,right_id=excluded.right_id,digest=excluded.digest',
      [
        ...this.scope,
        next.id,
        next.leaf,
        next.left_id,
        next.right_id,
        next.digest,
      ],
    );
    return next;
  }

  private async join(
    left: Node | null,
    right: Node | null,
  ): Promise<Node | null> {
    if (!left || !right) return left ?? right;
    if (this.above(left, right)) {
      return await this.set(
        left,
        await this.node(left.left_id),
        await this.join(await this.node(left.right_id), right),
      );
    }
    return await this.set(
      right,
      await this.join(left, await this.node(right.left_id)),
      await this.node(right.right_id),
    );
  }

  async change(
    root: Node | null,
    id: string,
    leaf: string | null,
  ): Promise<Node | null> {
    if (!root) {
      return leaf === null ? null : await this.set(
        { id, leaf, left_id: null, right_id: null, digest: '' },
        null,
        null,
      );
    }
    const [left, right] = await Promise.all([
      this.node(root.left_id),
      this.node(root.right_id),
    ]);
    if (root.id === id) {
      if (leaf !== null) return await this.set({ ...root, leaf }, left, right);
      await this.conn.execute(
        'DELETE FROM backup_digest_nodes WHERE localpart=? AND version_no=? AND id=?',
        [...this.scope, id],
      );
      return await this.join(left, right);
    }
    if (id < root.id) {
      const child = await this.change(left, id, leaf);
      if (!child || !this.above(child, root)) {
        return await this.set(root, child, right);
      }
      const down = await this.set(root, await this.node(child.right_id), right);
      return await this.set(child, await this.node(child.left_id), down);
    }
    const child = await this.change(right, id, leaf);
    if (!child || !this.above(child, root)) {
      return await this.set(root, left, child);
    }
    const down = await this.set(root, left, await this.node(child.left_id));
    return await this.set(child, down, await this.node(child.right_id));
  }
}

export type DigestChange = {
  room: string;
  session: string;
  payload: string | null;
};

export async function updateBackupDigest(
  conn: Conn,
  user: string,
  version: number,
  changes: Iterable<DigestChange> | AsyncIterable<DigestChange>,
) {
  const [versionRow] = await conn.query(
    'SELECT digest_root FROM backup_versions WHERE localpart=? AND version_no=?',
    [user, version],
  );
  const tree = new BackupDigest(conn, [user, version]);
  let root = await tree.node(versionRow.digest_root as string | null);
  for await (const { room, session, payload } of changes) {
    root = await tree.change(
      root,
      JSON.stringify([room, session]),
      payload === null
        ? null
        : backupHash(['backup-leaf', room, session, registerJson(payload)]),
    );
  }
  await conn.execute(
    'UPDATE backup_versions SET digest_root=?,key_digest=? WHERE localpart=? AND version_no=?',
    [root?.id ?? null, root?.digest ?? EMPTY_KEY_DIGEST, user, version],
  );
}

export async function resetBackupDigest(
  conn: Conn,
  user: string,
  version?: number,
) {
  const where = 'localpart=?' +
    (version === undefined ? '' : ' AND version_no=?');
  const args = version === undefined ? [user] : [user, version];
  await conn.execute('DELETE FROM backup_digest_nodes WHERE ' + where, args);
  await conn.execute(
    'UPDATE backup_versions SET digest_root=NULL,key_digest=? WHERE ' + where,
    [EMPTY_KEY_DIGEST, ...args],
  );
}
