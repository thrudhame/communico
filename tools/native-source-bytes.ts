import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';

/** Compare raw files (and symlink text) to the qualified Git blob IDs. */
function verifySourceBytes(tree: string, index: Buffer): void {
  let start = 0;
  while (start < index.length) {
    const end = index.indexOf(0, start);
    const tab = index.indexOf(9, start);
    if (tab < start || end <= tab) throw new Error('invalid Turso index entry');
    const [mode, id, stage] = index.toString('ascii', start, tab).split(' ');
    const name = index.subarray(tab + 1, end);
    start = end + 1;
    const pathname = Buffer.concat([Buffer.from(`${tree}/`), name]);
    const metadata = lstatSync(pathname);
    if (
      stage !== '0' ||
      (mode === '120000'
        ? !metadata.isSymbolicLink()
        : !['100644', '100755'].includes(mode) || !metadata.isFile())
    ) throw new Error(`invalid Turso source entry: ${name}`);
    const bytes = mode === '120000'
      ? readlinkSync(pathname, { encoding: 'buffer' })
      : readFileSync(pathname);
    const actual = createHash('sha1').update(`blob ${bytes.length}\0`).update(
      bytes,
    ).digest('hex');
    if (id !== actual) throw new Error(`Turso source bytes differ: ${name}`);
  }
}

const [tree, index] = Deno.args;
verifySourceBytes(tree, readFileSync(index));
