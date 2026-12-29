import { createHash } from 'node:crypto';
import { dirname, join } from '@std/path';
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import { resolveNativeLibrary } from '#engine/runtime-paths.ts';
import {
  type ArchiveBuildCompat,
  assertArchiveBuildCompatible,
  createArchiveBuildCompat,
  validateArchiveBuildCompat,
} from '#engine/backup/automated/log-compat.ts';
import {
  fileDigest,
  fileRange,
  inspectLml2Log,
  type Lml2FramePosition,
  type Lml2Header,
  type Lml2Inspection,
  requireProof,
  sha256Hex,
} from '#engine/backup/automated/log-format.ts';
import {
  captureManagedHttps,
  mergeManagedHttpsCaptures,
} from '#engine/backup/automated/managed-https.ts';
import type {
  CaptureItem,
  CaptureSource,
} from '#engine/backup/automated/runtime.ts';
import { type Row, Turso } from '#engine/store/ffi.ts';
import type { Store } from '#engine/store/index.ts';

export const LML2_DESCRIPTOR_PATH = 'store-lml2/descriptor.json';

const BASE_CHUNK_BYTES = 128 * 1024;
const EXTENT_SLICE_BYTES = 64 * 1024;
const DEFAULT_LIMIT_BYTES = 32 * 1024 * 1024;
export const MAX_DESCRIPTOR_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_FILE_EXTENTS = 256;
const sha256Pattern = /^[0-9a-f]{64}$/;
const decimalPattern = /^(?:0|[1-9][0-9]*)$/;
const saltPattern = /^[0-9a-f]{16}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const databasePathPattern =
  /^(?:server\/data\.db|(?:rooms|tenants)\/[a-f0-9]{32}\/data\.db)$/;

export type Lml2ArchivedBase = {
  size: number;
  sha256: string;
  durable: string;
  chunks: {
    offset: number;
    size: number;
    sha256: string;
    itemPath: string;
  }[];
};

export type Lml2ArchivedExtent = {
  generation: number;
  start: number;
  end: number;
  floor: string;
  header: Lml2Header;
  frame: Lml2FramePosition;
  sha256: string;
  itemPath: string;
};

export type Lml2ArchivedFile = {
  path: string;
  id: string | null;
  incarnation: string;
  base: Lml2ArchivedBase;
  extents: Lml2ArchivedExtent[];
};

export type Lml2ArchiveDescriptor = {
  format: 2;
  compat: ArchiveBuildCompat;
  files: Lml2ArchivedFile[];
};

type ArchiveIdentity = {
  dev: number;
  ino: number;
  size: number;
  modified: string;
  changed: string;
};

type ArchivePosition = {
  path: string;
  seq: number;
  epoch: number;
  arm: number | null;
  source: ArchiveIdentity | null;
  log: number;
  wal: number;
  gap: string | null;
  sealedOrigin: number;
  sealed: number[];
  discarded: number;
  released: number;
  synced: number;
  drained: number;
  handoffs: number;
  liveBytes: number;
  handoffBytes: number;
};

type Cursor = { generation: number; offset: number };

type DestinationFileHead = {
  arm: number;
  incarnation: string;
  id: string | null;
  sourceDev: number;
  sourceIno: number;
  origin: number;
  base: Lml2ArchivedBase;
  extents: Lml2ArchivedExtent[];
  cursor: Cursor;
};

type DestinationState = {
  files: Map<string, DestinationFileHead>;
  reseedPaths: Set<string>;
  recipient?: string;
};

type BaseHold = {
  databasePath: string;
  release: () => Promise<void>;
};

type PreparedHead = {
  head: DestinationFileHead;
  baseHold?: BaseHold;
  initialExtentCount: number;
};

type PlannedExtent = {
  generation: number;
  start: number;
  end: number;
  floor: string;
  prior?: Lml2Inspection;
};

export class ArchiveReseedRequiredError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`archive reseed required for ${path}: ${reason}`);
    this.name = 'ArchiveReseedRequiredError';
  }
}

function activeGeneration(position: ArchivePosition): number {
  return position.sealedOrigin + position.sealed.length;
}

function sealedEnd(
  position: ArchivePosition,
  generation: number,
): number | undefined {
  const index = generation - position.sealedOrigin;
  return index >= 0 && index < position.sealed.length
    ? position.sealed[index]
    : undefined;
}

function before(left: Cursor, right: Cursor): boolean {
  return left.generation < right.generation ||
    (left.generation === right.generation && left.offset < right.offset);
}

function sameSource(head: DestinationFileHead, position: ArchivePosition) {
  return position.source !== null && head.sourceDev === position.source.dev &&
    head.sourceIno === position.source.ino;
}

function assertPositionUsable(
  position: ArchivePosition,
  path: string,
): void {
  if (
    position.gap !== null || position.arm === null || position.source === null
  ) {
    throw new ArchiveReseedRequiredError(
      path,
      position.gap ?? 'native source has no armed identity',
    );
  }
}

function assertSafeInteger(value: unknown, description: string): number {
  requireProof(
    Number.isSafeInteger(value) && (value as number) >= 0,
    `invalid ${description}`,
  );
  return value as number;
}

function assertSha256(value: unknown, description: string): string {
  requireProof(
    typeof value === 'string' && sha256Pattern.test(value),
    `invalid ${description}`,
  );
  return value;
}

function assertDecimal(value: unknown, description: string): string {
  requireProof(
    typeof value === 'string' && decimalPattern.test(value),
    `invalid ${description}`,
  );
  return value;
}

function assertObject(
  value: unknown,
  keys: readonly string[],
  description: string,
): Record<string, unknown> {
  requireProof(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    `${description} must be an object`,
  );
  const candidate = value as Record<string, unknown>;
  requireProof(
    Object.keys(candidate).length === keys.length &&
      keys.every((key) => Object.hasOwn(candidate, key)),
    `${description} has missing or unknown fields`,
  );
  return candidate;
}

function parseHeader(value: unknown): Lml2Header {
  const header = assertObject(
    value,
    ['version', 'salt', 'sha256'],
    'LML2 header',
  );
  requireProof(header.version === 2, 'unsupported archived LML2 version');
  requireProof(
    typeof header.salt === 'string' && saltPattern.test(header.salt),
    'invalid archived LML2 salt',
  );
  return {
    version: 2,
    salt: header.salt,
    sha256: assertSha256(header.sha256, 'archived LML2 header digest'),
  };
}

function parseFrame(value: unknown, end: number): Lml2FramePosition {
  const frame = assertObject(value, [
    'offset',
    'count',
    'firstCommit',
    'lastCommit',
    'maxCommit',
    'maxFrameBytes',
    'crc',
  ], 'LML2 frame position');
  const offset = assertSafeInteger(frame.offset, 'archived frame offset');
  const count = assertSafeInteger(frame.count, 'archived frame count');
  const maxFrameBytes = assertSafeInteger(
    frame.maxFrameBytes,
    'archived maximum frame size',
  );
  const crc = assertSafeInteger(frame.crc, 'archived frame CRC');
  requireProof(
    offset === end && count > 0 && maxFrameBytes > 0 && crc <= 0xffffffff,
    'invalid archived frame geometry',
  );
  return {
    offset,
    count,
    firstCommit: assertDecimal(frame.firstCommit, 'archived first commit'),
    lastCommit: assertDecimal(frame.lastCommit, 'archived last commit'),
    maxCommit: assertDecimal(frame.maxCommit, 'archived maximum commit'),
    maxFrameBytes,
    crc,
  };
}

function parseBase(value: unknown): Lml2ArchivedBase {
  const base = assertObject(
    value,
    ['size', 'sha256', 'durable', 'chunks'],
    'archive base',
  );
  const size = assertSafeInteger(base.size, 'archive base size');
  requireProof(size > 0 && Array.isArray(base.chunks), 'invalid archive base');
  const sha256 = assertSha256(base.sha256, 'archive base digest');
  const durable = assertDecimal(base.durable, 'archive base durable watermark');
  let offset = 0;
  const chunkValues = base.chunks;
  const chunks = chunkValues.map((candidate, index) => {
    const chunk = assertObject(candidate, [
      'offset',
      'size',
      'sha256',
      'itemPath',
    ], 'archive base chunk');
    const chunkOffset = assertSafeInteger(
      chunk.offset,
      'archive base chunk offset',
    );
    const chunkSize = assertSafeInteger(
      chunk.size,
      'archive base chunk size',
    );
    const chunkSha256 = assertSha256(
      chunk.sha256,
      'archive base chunk digest',
    );
    requireProof(
      chunkOffset === offset && chunkSize > 0 &&
        chunkSize <= BASE_CHUNK_BYTES &&
        chunkSize <= size - offset &&
        (index === chunkValues.length - 1 || chunkSize === BASE_CHUNK_BYTES),
      'archive base chunks are not contiguous 128 KiB extents',
    );
    requireProof(
      chunk.itemPath === `store-lml2/base/${chunkSha256}`,
      'archive base chunk item path differs from its digest',
    );
    offset += chunkSize;
    return {
      offset: chunkOffset,
      size: chunkSize,
      sha256: chunkSha256,
      itemPath: chunk.itemPath as string,
    };
  });
  requireProof(
    offset === size && chunks.length > 0,
    'archive base coverage is incomplete',
  );
  return { size, sha256, durable, chunks };
}

function parseExtent(value: unknown): Lml2ArchivedExtent {
  const extent = assertObject(value, [
    'generation',
    'start',
    'end',
    'floor',
    'header',
    'frame',
    'sha256',
    'itemPath',
  ], 'archive extent');
  const generation = assertSafeInteger(
    extent.generation,
    'archive extent generation',
  );
  const start = assertSafeInteger(extent.start, 'archive extent start');
  const end = assertSafeInteger(extent.end, 'archive extent end');
  requireProof(end > start, 'archive extent is empty or reversed');
  const sha256 = assertSha256(extent.sha256, 'archive extent digest');
  requireProof(
    extent.itemPath === `store-lml2/extents/${sha256}.lml2`,
    'archive extent item path differs from its digest',
  );
  return {
    generation,
    start,
    end,
    floor: assertDecimal(extent.floor, 'archive extent durable floor'),
    header: parseHeader(extent.header),
    frame: parseFrame(extent.frame, end),
    sha256,
    itemPath: extent.itemPath as string,
  };
}

export function validateLml2ArchiveDescriptor(
  value: unknown,
): Lml2ArchiveDescriptor {
  const descriptor = assertObject(
    value,
    ['format', 'compat', 'files'],
    'LML2 descriptor',
  );
  requireProof(descriptor.format === 2, 'unsupported LML2 descriptor format');
  requireProof(
    Array.isArray(descriptor.files),
    'LML2 descriptor files must be an array',
  );
  const paths = new Set<string>();
  const files = descriptor.files.map((candidate): Lml2ArchivedFile => {
    const file = assertObject(candidate, [
      'path',
      'id',
      'incarnation',
      'base',
      'extents',
    ], 'archived database');
    requireProof(
      typeof file.path === 'string' && databasePathPattern.test(file.path) &&
        !paths.has(file.path),
      'archived database path is invalid or duplicated',
    );
    paths.add(file.path);
    requireProof(
      (file.path === 'server/data.db' && file.id === null) ||
        (file.path !== 'server/data.db' && typeof file.id === 'string' &&
          file.id.length > 0),
      'archived database id does not match its path',
    );
    requireProof(
      typeof file.incarnation === 'string' &&
        uuidPattern.test(file.incarnation),
      'archived database incarnation is not a UUID',
    );
    requireProof(
      Array.isArray(file.extents),
      'archived extents must be an array',
    );
    const extents = file.extents.map(parseExtent);
    let previous: Lml2ArchivedExtent | undefined;
    const salts = new Set<string>();
    for (const extent of extents) {
      if (!previous || extent.generation !== previous.generation) {
        requireProof(
          extent.start === 0 &&
            (!previous || extent.generation === previous.generation + 1) &&
            extent.floor ===
              (previous?.frame.maxCommit ?? parseBase(file.base).durable) &&
            !salts.has(extent.header.salt),
          'archive generations are missing, repeated or discontinuous',
        );
        salts.add(extent.header.salt);
      } else {
        requireProof(
          extent.start === previous.end && extent.floor === previous.floor &&
            canonicalJson(extent.header) === canonicalJson(previous.header),
          'archive extent continuity lost',
        );
      }
      previous = extent;
    }
    return {
      path: file.path,
      id: file.id as string | null,
      incarnation: file.incarnation,
      base: parseBase(file.base),
      extents,
    };
  });
  requireProof(
    files.some((file) => file.path === 'server/data.db'),
    'LML2 descriptor has no server database',
  );
  return {
    format: 2,
    compat: validateArchiveBuildCompat(descriptor.compat),
    files,
  };
}

async function writeAll(file: Deno.FsFile, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const written = await file.write(bytes.subarray(offset));
    requireProof(written > 0, 'zero-length archive write');
    offset += written;
  }
}

async function readWholeRange(
  path: string,
  start: number,
  end: number,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(end - start);
  let offset = 0;
  for await (const chunk of fileRange(path, start, end, BASE_CHUNK_BYTES)) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  requireProof(offset === bytes.length, 'short archive range read');
  return bytes;
}

async function removeIfPresent(path: string): Promise<void> {
  try {
    await Deno.remove(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

function defaultLibraryPath(): string {
  try {
    return config().store.library;
  } catch {
    return './.native/libturso_ffi.so';
  }
}

export class LiveLogArchiveSession {
  private readonly destinations = new Map<string, DestinationState>();
  private closed = false;

  private constructor(
    private readonly root: string,
    private readonly spool: string,
    private readonly ffi: Turso,
    private readonly compat: ArchiveBuildCompat,
    private readonly maxDescriptorBytes: number,
    private readonly maxFileExtents: number,
  ) {}

  static async open(options: {
    storeDir: string;
    spoolDir: string;
    libraryPath?: string;
    limitBytes?: number;
    maxDescriptorBytes?: number;
    maxFileExtents?: number;
  }): Promise<LiveLogArchiveSession | null> {
    await Deno.mkdir(options.storeDir, { recursive: true, mode: 0o700 });
    const libraryPath = await resolveNativeLibrary(
      options.libraryPath ?? defaultLibraryPath(),
      options.storeDir,
    );
    const ffi = new Turso(libraryPath);
    if (!ffi.hasArchive()) {
      ffi.close();
      return null;
    }
    const maxDescriptorBytes = options.maxDescriptorBytes ??
      MAX_DESCRIPTOR_BYTES;
    const maxFileExtents = options.maxFileExtents ?? DEFAULT_MAX_FILE_EXTENTS;
    requireProof(
      Number.isSafeInteger(maxDescriptorBytes) && maxDescriptorBytes > 0 &&
        maxDescriptorBytes <= MAX_DESCRIPTOR_BYTES,
      'invalid maximum LML2 descriptor byte limit',
    );
    requireProof(
      Number.isSafeInteger(maxFileExtents) && maxFileExtents > 0,
      'invalid maximum LML2 file extent count',
    );
    let started = false;
    let root = '';
    let spool = '';
    try {
      await Deno.mkdir(options.storeDir, { recursive: true, mode: 0o700 });
      await Deno.mkdir(options.spoolDir, { recursive: true, mode: 0o700 });
      await Deno.chmod(options.spoolDir, 0o700);
      root = await Deno.realPath(options.storeDir);
      const spoolRoot = await Deno.realPath(options.spoolDir);
      spool = join(spoolRoot, 'session-' + crypto.randomUUID());
      await Deno.mkdir(spool, { mode: 0o700 });
      const info = await ffi.buildInfo();
      const compat = createArchiveBuildCompat(
        info,
        await fileDigest(libraryPath),
      );
      await ffi.archive({
        op: 'start',
        root,
        spool,
        limit: options.limitBytes ?? DEFAULT_LIMIT_BYTES,
      });
      started = true;
      return new LiveLogArchiveSession(
        root,
        spool,
        ffi,
        compat,
        maxDescriptorBytes,
        maxFileExtents,
      );
    } catch (error) {
      try {
        if (started) await ffi.archive({ op: 'stop', root });
        if (spool) await removeIfPresent(spool);
      } finally {
        ffi.close();
      }
      throw error;
    }
  }

  forgetDestination(destinationId: string): void {
    this.destinations.delete(destinationId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.ffi.archive({ op: 'stop', root: this.root });
      await removeIfPresent(this.spool);
    } finally {
      this.ffi.close();
    }
  }

  private path(relative: string): string {
    requireProof(
      databasePathPattern.test(relative),
      'invalid archive database path',
    );
    return join(this.root, relative);
  }

  private position(
    relative: string,
    op = 'position',
    seq?: number,
    arm?: number,
    offset?: number,
  ): Promise<ArchivePosition> {
    return this.ffi.archive<ArchivePosition>({
      op,
      root: this.root,
      path: this.path(relative),
      seq,
      arm,
      offset,
    });
  }

  private positions(paths: readonly string[]): Promise<ArchivePosition[]> {
    return this.ffi.archive<ArchivePosition[]>({
      op: 'positions',
      root: this.root,
      paths: paths.map((path) => this.path(path)),
    });
  }

  private async seed(
    store: Store,
    path: string,
    rearm: boolean,
  ): Promise<PreparedHead> {
    if (rearm) {
      for (const destination of this.destinations.values()) {
        destination.reseedPaths.add(path);
      }
    }
    const baseline = await store.archiveBaseline(path, async (read, id) => {
      const before = await this.position(path);
      const durable = await read();
      const position = await this.position(
        path,
        rearm ? 'arm' : 'position',
        before.seq,
      );
      assertPositionUsable(position, path);
      requireProof(
        position.source!.size > 0 && position.log === 0 && position.wal === 0 &&
          position.synced === 0 && position.drained === 0,
        'archive base is not a quiescent checkpoint',
      );
      return { position, durable, id };
    });
    let baselineReleased = false;
    let retain: (() => Promise<void>) | undefined;
    try {
      const { position, durable, id } = baseline.value;
      const databasePath = this.path(path);
      const hash = createHash('sha256');
      const chunks: Lml2ArchivedBase['chunks'] = [];
      let offset = 0;
      for await (
        const bytes of fileRange(
          databasePath,
          0,
          position.source!.size,
          BASE_CHUNK_BYTES,
        )
      ) {
        hash.update(bytes);
        const chunkSha256 = sha256Hex(bytes);
        chunks.push({
          offset,
          size: bytes.length,
          sha256: chunkSha256,
          itemPath: `store-lml2/base/${chunkSha256}`,
        });
        offset += bytes.length;
      }
      requireProof(offset > 0, 'archive base is empty');
      const base: Lml2ArchivedBase = {
        size: offset,
        sha256: hash.digest('hex'),
        durable,
        chunks,
      };
      retain = await store.retainArchiveBase(path);
      await baseline.release();
      baselineReleased = true;
      const origin = activeGeneration(position);
      return {
        head: {
          arm: position.arm!,
          incarnation: crypto.randomUUID(),
          id,
          sourceDev: position.source!.dev,
          sourceIno: position.source!.ino,
          origin,
          base,
          extents: [],
          cursor: { generation: origin, offset: 0 },
        },
        baseHold: { databasePath, release: retain },
        initialExtentCount: 0,
      };
    } catch (error) {
      try {
        if (!baselineReleased) await baseline.release();
      } finally {
        await retain?.();
      }
      throw error;
    }
  }

  private async prepareHead(
    store: Store,
    state: DestinationState,
    path: string,
  ): Promise<PreparedHead> {
    const position = await this.position(path);
    const existing = state.files.get(path);
    const stale = existing !== undefined && (
      existing.arm !== position.arm || !sameSource(existing, position) ||
      existing.extents.length >= this.maxFileExtents ||
      (position.arm === existing.arm && before(existing.cursor, {
        generation: position.discarded,
        offset: position.released,
      }))
    );
    if (
      existing !== undefined && !state.reseedPaths.has(path) && !stale &&
      position.gap === null
    ) {
      return {
        head: {
          ...existing,
          base: {
            ...existing.base,
            chunks: existing.base.chunks.map((chunk) => ({ ...chunk })),
          },
          extents: existing.extents.map((extent) => ({ ...extent })),
          cursor: { ...existing.cursor },
        },
        initialExtentCount: existing.extents.length,
      };
    }
    const rearm = position.gap !== null || position.arm === null ||
      position.source === null ||
      (existing !== undefined && existing.arm === position.arm &&
        !sameSource(existing, position));
    return await this.seed(store, path, rearm);
  }

  private planExtents(
    prepared: PreparedHead,
    position: ArchivePosition,
    path: string,
  ): { plans: PlannedExtent[]; cursor: Cursor } {
    assertPositionUsable(position, path);
    const head = prepared.head;
    requireProof(
      head.arm === position.arm && sameSource(head, position),
      'archive incarnation changed during capture',
    );
    let cursor = { ...head.cursor };
    const active = activeGeneration(position);
    if (
      cursor.generation < position.sealedOrigin || cursor.generation > active
    ) {
      throw new ArchiveReseedRequiredError(
        path,
        'accepted cursor is outside retained history',
      );
    }
    const plans: PlannedExtent[] = [];
    for (;;) {
      const sealed = sealedEnd(position, cursor.generation);
      const end = sealed ??
        (cursor.generation === active && position.synced > 0
          ? position.synced
          : undefined);
      if (end === undefined) break;
      if (cursor.offset > end) {
        throw new ArchiveReseedRequiredError(
          path,
          'accepted cursor exceeds the captured generation',
        );
      }
      if (cursor.offset === end) {
        if (sealed === undefined) break;
        cursor = { generation: cursor.generation + 1, offset: 0 };
        continue;
      }
      const previous = head.extents.at(-1);
      const prior = previous?.generation === cursor.generation &&
          previous.frame.offset === cursor.offset
        ? { header: previous.header, frame: previous.frame }
        : undefined;
      requireProof(
        cursor.offset === 0 || prior !== undefined,
        'archive suffix has no matching prior frame proof',
      );
      const floor = prior
        ? previous!.floor
        : previous?.frame.maxCommit ?? head.base.durable;
      plans.push({
        generation: cursor.generation,
        start: cursor.offset,
        end,
        floor,
        prior,
      });
      cursor = sealed !== undefined
        ? { generation: cursor.generation + 1, offset: 0 }
        : { generation: cursor.generation, offset: end };
      break;
    }
    return { plans, cursor };
  }

  private async stageExtent(
    path: string,
    position: ArchivePosition,
    plan: PlannedExtent,
    stagedPath: string,
  ): Promise<Lml2ArchivedExtent> {
    const staged = await this.ffi.archive<ArchivePosition>({
      op: 'stage',
      root: this.root,
      path: this.path(path),
      arm: position.arm,
      seq: plan.generation,
      offset: plan.start,
      generation: activeGeneration(position),
      end: position.synced,
    });
    assertPositionUsable(staged, path);
    requireProof(
      staged.arm === position.arm &&
        staged.source?.dev === position.source?.dev &&
        staged.source?.ino === position.source?.ino,
      'archive source changed while staging an extent',
    );
    const hash = createHash('sha256');
    let written = 0;
    using output = await Deno.open(stagedPath, {
      createNew: true,
      write: true,
      mode: 0o600,
    });
    const readSlice = async (offset: number, end: number): Promise<string> => {
      try {
        const slice = await this.ffi.archive<{ hex: string }>({
          op: 'slice',
          root: this.root,
          path: this.path(path),
          arm: position.arm,
          seq: plan.generation,
          offset,
          end,
        });
        return slice.hex;
      } catch (error) {
        throw new ArchiveReseedRequiredError(
          path,
          `native extent ${plan.generation} at ${offset} is unavailable: ${error}`,
        );
      }
    };
    async function* bytes(): AsyncGenerator<Uint8Array> {
      for (let offset = plan.start; offset < plan.end;) {
        const end = Math.min(offset + EXTENT_SLICE_BYTES, plan.end);
        const hex = await readSlice(offset, end);
        requireProof(
          hex.length === 2 * (end - offset),
          'native extent slice has the wrong size',
        );
        const chunk = Uint8Array.fromHex(hex);
        hash.update(chunk);
        await writeAll(output, chunk);
        written += chunk.length;
        offset = end;
        yield chunk;
      }
    }
    const inspection = await inspectLml2Log(
      bytes(),
      plan.end,
      plan.floor,
      plan.prior,
    );
    requireProof(
      written === plan.end - plan.start,
      'staged extent length differs from its plan',
    );
    await output.sync();
    const sha256 = hash.digest('hex');
    return {
      generation: plan.generation,
      start: plan.start,
      end: plan.end,
      floor: plan.floor,
      header: inspection.header,
      frame: inspection.frame,
      sha256,
      itemPath: `store-lml2/extents/${sha256}.lml2`,
    };
  }

  private reseedRead(
    state: DestinationState,
    path: string,
    description: string,
  ): () => Promise<Uint8Array> {
    return () => {
      // A single index miss (for example after kit rotation or local index
      // loss) affects the whole destination namespace, so reseed all cached
      // databases together instead of failing one database per retry.
      for (const cached of state.files.keys()) state.reseedPaths.add(cached);
      state.reseedPaths.add(path);
      return Promise.reject(
        new ArchiveReseedRequiredError(
          path,
          `${description} is absent from the destination index`,
        ),
      );
    };
  }

  private releaseCursor(
    head: DestinationFileHead,
    position: ArchivePosition,
  ): Cursor {
    const active = activeGeneration(position);
    let cursor: Cursor = { generation: 0, offset: 0 };
    if (head.origin > 0) {
      const end = sealedEnd(position, head.origin - 1);
      if (end !== undefined) {
        cursor = { generation: head.origin - 1, offset: end };
      }
    }
    for (let generation = head.origin; generation < active; generation++) {
      const end = sealedEnd(position, generation);
      if (end === undefined) break;
      if (
        head.cursor.generation < generation ||
        (head.cursor.generation === generation && head.cursor.offset < end)
      ) {
        break;
      }
      cursor = { generation, offset: end };
    }
    return cursor;
  }

  private async releaseConsumed(paths: readonly string[]): Promise<void> {
    for (const path of paths) {
      const current = await this.position(path);
      if (current.gap !== null || current.arm === null) continue;
      let minimum: Cursor | undefined;
      let eligible = true;
      for (const destination of this.destinations.values()) {
        const head = destination.files.get(path);
        if (!head || head.arm !== current.arm || !sameSource(head, current)) {
          eligible = false;
          break;
        }
        const cursor = this.releaseCursor(head, current);
        if (minimum === undefined || before(cursor, minimum)) minimum = cursor;
      }
      if (
        !eligible || minimum === undefined ||
        (minimum.generation === 0 && minimum.offset === 0)
      ) {
        continue;
      }
      await this.position(
        path,
        'release',
        minimum.generation,
        current.arm,
        minimum.offset,
      );
    }
  }

  createCaptureSource(
    store: Store,
    options: { stateDir: string },
  ): CaptureSource {
    return async (
      { signal, destinationId, cutAt, includeManagedHttpsKeys, recipient },
    ) => {
      if (this.closed) throw new Error('log archive session is closed');
      signal.throwIfAborted();
      await Deno.mkdir(options.stateDir, { recursive: true, mode: 0o700 });
      const state = this.destinations.get(destinationId) ?? {
        files: new Map<string, DestinationFileHead>(),
        reseedPaths: new Set<string>(),
      };
      if (
        recipient !== undefined && state.recipient !== undefined &&
        state.recipient !== recipient
      ) {
        state.files.clear();
        state.reseedPaths.clear();
      }
      this.destinations.set(destinationId, state);
      const stage = await Deno.makeTempDir({
        dir: options.stateDir,
        prefix: '.capture-lml2-',
      });
      const holds: BaseHold[] = [];
      let retained = false;
      let published = false;
      let cleaned = false;
      const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        const results = await Promise.allSettled([
          removeIfPresent(stage),
          ...holds.splice(0).reverse().map((hold) => hold.release()),
        ]);
        const errors = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : []
        );
        if (errors.length) {
          throw new AggregateError(errors, 'LML2 capture cleanup failed');
        }
      };
      try {
        const managedStageDir = join(stage, 'managed-https');
        const managedBefore = await captureManagedHttps({
          storeDir: store.directory,
          includeManagedHttpsKeys,
          signal,
          stageDir: managedStageDir,
        });
        const expected = await store.archiveInventory();
        const prepared = new Map<string, PreparedHead>();
        for (const path of expected) {
          signal.throwIfAborted();
          const head = await this.prepareHead(store, state, path);
          prepared.set(path, head);
          if (head.baseHold) holds.push(head.baseHold);
        }
        const cut = await store.archiveCut(async (paths) => {
          const positions = await this.positions(paths);
          return paths.map((path, index) => ({
            path,
            position: positions[index],
          }));
        }, expected);
        const nextHeads = new Map<string, DestinationFileHead>();
        const stagedExtents = new Map<string, string>();
        let extentOrdinal = 0;
        for (const { path, position } of cut.value) {
          signal.throwIfAborted();
          const current = prepared.get(path)!;
          for (;;) {
            const { plans, cursor } = this.planExtents(current, position, path);
            if (plans.length === 0) {
              current.head.cursor = cursor;
              break;
            }
            requireProof(
              plans.length === 1,
              'archive extent planner returned multiple ranges',
            );
            const plan = plans[0];
            const stagedPath = join(
              stage,
              'extents',
              `${extentOrdinal++}.lml2`,
            );
            await Deno.mkdir(dirname(stagedPath), {
              recursive: true,
              mode: 0o700,
            });
            const extent = await this.stageExtent(
              path,
              position,
              plan,
              stagedPath,
            );
            if (plan.prior === undefined) {
              requireProof(
                !current.head.extents.some((existing) =>
                  existing.generation !== extent.generation &&
                  existing.header.salt === extent.header.salt
                ),
                'duplicate native generation salt',
              );
            }
            current.head.extents.push(extent);
            current.head.cursor = cursor;
            stagedExtents.set(extent.itemPath, stagedPath);
          }
          nextHeads.set(path, current.head);
        }
        const descriptor: Lml2ArchiveDescriptor = {
          format: 2,
          compat: this.compat,
          files: expected.map((path) => {
            const head = nextHeads.get(path)!;
            return {
              path,
              id: head.id,
              incarnation: head.incarnation,
              base: head.base,
              extents: head.extents,
            };
          }),
        };
        const items = new Map<string, CaptureItem>();
        const addItem = (item: CaptureItem) => {
          const existing = items.get(item.path);
          if (!existing || (existing.knownPlaintext && !item.knownPlaintext)) {
            items.set(item.path, item);
          }
        };
        for (const path of expected) {
          const current = prepared.get(path)!;
          const head = current.head;
          for (const chunk of head.base.chunks) {
            if (current.baseHold) {
              const hold = current.baseHold;
              addItem({
                path: chunk.itemPath,
                scope: 'store-lml2:base',
                readPlaintext: async () => {
                  signal.throwIfAborted();
                  return await readWholeRange(
                    hold.databasePath,
                    chunk.offset,
                    chunk.offset + chunk.size,
                  );
                },
              });
            } else {
              addItem({
                path: chunk.itemPath,
                scope: 'store-lml2:base',
                knownPlaintext: { sha256: chunk.sha256, bytes: chunk.size },
                readPlaintext: this.reseedRead(state, path, 'base chunk'),
              });
            }
          }
          for (const [index, extent] of head.extents.entries()) {
            const stagedPath = stagedExtents.get(extent.itemPath);
            if (index >= current.initialExtentCount && stagedPath) {
              addItem({
                path: extent.itemPath,
                scope: 'store-lml2:extent',
                readPlaintext: async () => {
                  signal.throwIfAborted();
                  return await Deno.readFile(stagedPath);
                },
              });
            } else {
              addItem({
                path: extent.itemPath,
                scope: 'store-lml2:extent',
                knownPlaintext: {
                  sha256: extent.sha256,
                  bytes: extent.end - extent.start,
                },
                readPlaintext: this.reseedRead(state, path, 'prior extent'),
              });
            }
          }
        }
        const descriptorBytes = new TextEncoder().encode(
          canonicalJson(descriptor),
        );
        if (descriptorBytes.length > this.maxDescriptorBytes) {
          for (const file of descriptor.files) {
            if (file.extents.length > 0) state.reseedPaths.add(file.path);
          }
          throw new Error(
            `LML2 archive descriptor (${descriptorBytes.length} bytes) exceeds maximum recovery limit (${this.maxDescriptorBytes} bytes)`,
          );
        }
        addItem({
          path: LML2_DESCRIPTOR_PATH,
          scope: 'store-lml2:descriptor',
          plaintext: descriptorBytes,
        });
        const managedAfter = await captureManagedHttps({
          storeDir: store.directory,
          includeManagedHttpsKeys,
          signal,
          stageDir: managedStageDir,
        });
        const managedHttps = mergeManagedHttpsCaptures(
          managedBefore,
          managedAfter,
        );
        for (const item of managedHttps.items) addItem(item);
        signal.throwIfAborted();
        retained = true;
        return {
          cutAt,
          items: [...items.values()].sort((left, right) =>
            left.path.localeCompare(right.path)
          ),
          counts: {
            rooms: expected.filter((path) => path.startsWith('rooms/')).length,
            accounts: expected.filter((path) =>
              path.startsWith('tenants/')
            ).length,
            media: 0,
          },
          configCategories: ['store', ...managedHttps.configCategories],
          onPublished: async () => {
            if (published) return;
            published = true;
            state.files = nextHeads;
            if (recipient !== undefined) state.recipient = recipient;
            for (const path of expected) state.reseedPaths.delete(path);
            await this.releaseConsumed(expected);
          },
          cleanup,
        };
      } catch (error) {
        if (error instanceof ArchiveReseedRequiredError) {
          state.reseedPaths.add(error.path);
        }
        throw error;
      } finally {
        if (!retained) await cleanup();
      }
    };
  }
}

async function objectSize(path: string): Promise<number> {
  try {
    const stat = await Deno.lstat(path);
    requireProof(
      stat.isFile && !stat.isSymlink,
      'archive object is not a regular file',
    );
    return stat.size;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return 0;
    throw error;
  }
}

async function sidecarSizes(path: string) {
  return {
    database: await objectSize(path),
    log: await objectSize(path + '-log'),
    wal: await objectSize(path + '-wal'),
  };
}

async function openConnections(ffi: Turso, path: string) {
  const file = await ffi.open(path);
  const connections: number[] = [];
  const close = async () => {
    try {
      for (const connection of connections.reverse()) {
        try {
          await ffi.rollback(connection);
        } finally {
          await ffi.closeConnection(connection);
        }
      }
    } finally {
      await ffi.closeFile(file);
    }
  };
  try {
    connections.push(await ffi.connect(file));
    return { connections, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function watermark(ffi: Turso, connection: number): Promise<string> {
  const rows = await ffi.query(
    connection,
    `SELECT CAST(v AS TEXT) AS durable
     FROM __turso_internal_mvcc_meta WHERE k='persistent_tx_ts_max'`,
  );
  requireProof(
    rows.length === 1 && typeof rows[0].durable === 'string' &&
      decimalPattern.test(rows[0].durable),
    'invalid native durable watermark',
  );
  return rows[0].durable as string;
}

async function integrityCheck(ffi: Turso, connection: number): Promise<void> {
  const rows: Row[] = await ffi.query(connection, 'PRAGMA integrity_check');
  requireProof(
    rows.length === 1 && Object.values(rows[0])[0] === 'ok',
    'restored native integrity check failed',
  );
}

async function cleanCheckpoint(
  ffi: Turso,
  connection: number,
  path: string,
): Promise<string> {
  const rows = await ffi.checkpoint(connection, 'TRUNCATE');
  requireProof(
    rows.length === 1 && rows[0].busy === 0,
    `native TRUNCATE checkpoint failed: ${JSON.stringify(rows)}`,
  );
  const sizes = await sidecarSizes(path);
  requireProof(
    sizes.database > 0 && sizes.log === 0 && sizes.wal === 0,
    `native sidecars remain after checkpoint: ${JSON.stringify(sizes)}`,
  );
  return await watermark(ffi, connection);
}

async function syncDirectory(path: string): Promise<void> {
  using directory = await Deno.open(path, { read: true });
  await directory.sync();
}

async function copyVerifiedObject(
  candidateDir: string,
  itemPath: string,
  expectedSha256: string,
  expectedBytes: number,
  output: Deno.FsFile,
): Promise<void> {
  const path = join(candidateDir, itemPath);
  const stat = await Deno.lstat(path);
  requireProof(
    stat.isFile && !stat.isSymlink && stat.size === expectedBytes,
    `archive object size or type differs: ${itemPath}`,
  );
  const hash = createHash('sha256');
  let written = 0;
  for await (const bytes of fileRange(path, 0, stat.size, EXTENT_SLICE_BYTES)) {
    hash.update(bytes);
    await writeAll(output, bytes);
    written += bytes.length;
  }
  requireProof(
    written === expectedBytes && hash.digest('hex') === expectedSha256,
    `archive object digest differs: ${itemPath}`,
  );
}

async function verifyDatabase(
  ffi: Turso,
  path: string,
  expectedDurable: string,
): Promise<void> {
  const opened = await openConnections(ffi, path);
  try {
    const durable = await cleanCheckpoint(ffi, opened.connections[0], path);
    requireProof(
      durable === expectedDurable,
      'restored native durable watermark differs from the archive frame',
    );
    await integrityCheck(ffi, opened.connections[0]);
  } finally {
    await opened.close();
  }
}

export async function replayLml2ArchivePoint(options: {
  candidateDir: string;
  libraryPath?: string;
}): Promise<void> {
  const descriptorPath = join(options.candidateDir, LML2_DESCRIPTOR_PATH);
  const stat = await Deno.lstat(descriptorPath);
  requireProof(
    stat.isFile && !stat.isSymlink && stat.size > 0 &&
      stat.size <= MAX_DESCRIPTOR_BYTES,
    'invalid LML2 descriptor file',
  );
  const descriptor = validateLml2ArchiveDescriptor(
    JSON.parse(await Deno.readTextFile(descriptorPath)) as unknown,
  );
  const libraryPath = await resolveNativeLibrary(
    options.libraryPath ?? defaultLibraryPath(),
    options.candidateDir,
  );
  const ffi = new Turso(libraryPath);
  try {
    const info = await ffi.buildInfo();
    assertArchiveBuildCompatible(
      { compat: descriptor.compat },
      { info, librarySha256: await fileDigest(libraryPath) },
    );
    for (const file of descriptor.files) {
      const outputPath = join(options.candidateDir, 'store', file.path);
      await Deno.mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
      const baseHash = createHash('sha256');
      {
        using output = await Deno.open(outputPath, {
          createNew: true,
          write: true,
          mode: 0o600,
        });
        for (const chunk of file.base.chunks) {
          await copyVerifiedObject(
            options.candidateDir,
            chunk.itemPath,
            chunk.sha256,
            chunk.size,
            output,
          );
          for await (
            const bytes of fileRange(
              outputPath,
              chunk.offset,
              chunk.offset + chunk.size,
            )
          ) {
            baseHash.update(bytes);
          }
        }
        await output.sync();
      }
      requireProof(
        (await Deno.stat(outputPath)).size === file.base.size &&
          baseHash.digest('hex') === file.base.sha256,
        'reconstructed archive base digest or size differs',
      );
      const base = await openConnections(ffi, outputPath);
      try {
        requireProof(
          await watermark(ffi, base.connections[0]) === file.base.durable,
          'reconstructed base durable watermark differs',
        );
        await integrityCheck(ffi, base.connections[0]);
      } finally {
        await base.close();
      }
      const generations = new Map<number, Lml2ArchivedExtent[]>();
      for (const extent of file.extents) {
        const generation = generations.get(extent.generation) ?? [];
        generation.push(extent);
        generations.set(extent.generation, generation);
      }
      for (
        const [, extents] of [...generations.entries()].sort(
          (left, right) => left[0] - right[0],
        )
      ) {
        requireProof(
          (await sidecarSizes(outputPath)).log === 0 &&
            (await sidecarSizes(outputPath)).wal === 0,
          'pending native sidecar before installing an archived generation',
        );
        const sidecar = outputPath + '-log';
        {
          using output = await Deno.open(sidecar, {
            create: true,
            truncate: true,
            write: true,
            mode: 0o600,
          });
          for (const extent of extents) {
            await copyVerifiedObject(
              options.candidateDir,
              extent.itemPath,
              extent.sha256,
              extent.end - extent.start,
              output,
            );
          }
          await output.sync();
        }
        const last = extents.at(-1)!;
        requireProof(
          (await Deno.stat(sidecar)).size === last.end,
          'reconstructed native generation length differs',
        );
        const inspected = await inspectLml2Log(
          fileRange(sidecar, 0, last.end),
          last.end,
          last.floor,
        );
        requireProof(
          canonicalJson(inspected.header) === canonicalJson(last.header) &&
            canonicalJson(inspected.frame) === canonicalJson(last.frame),
          'reconstructed native generation proof differs',
        );
        await syncDirectory(dirname(outputPath));
        await verifyDatabase(ffi, outputPath, last.frame.maxCommit);
      }
      if (file.extents.length === 0) {
        await verifyDatabase(ffi, outputPath, file.base.durable);
      }
    }
    await Deno.remove(join(options.candidateDir, 'store-lml2'), {
      recursive: true,
    });
  } finally {
    ffi.close();
  }
}
