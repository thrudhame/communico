import { createHash } from 'node:crypto';

// Native layout: Turso core/mvcc/persistent_storage/logical_log.rs.
const HEADER_BYTES = 56;
const FRAME_HEADER_BYTES = 24;
const TRAILER_BYTES = 8;
const decimalPattern = /^(?:0|[1-9][0-9]*)$/;
export const CHUNK_BYTES = 4096;

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ ((value & 1) ? 0x82f63b78 : 0);
  }
  return value;
});

export function crc32c(bytes: Uint8Array, previous = 0): number {
  let crc = previous ^ -1;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ -1) >>> 0;
}

export function requireProof(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new Error(message);
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export type Lml2Header = { version: 2; salt: string; sha256: string };
export type Lml2FramePosition = {
  offset: number;
  count: number;
  firstCommit: string;
  lastCommit: string;
  maxCommit: string;
  maxFrameBytes: number;
  crc: number;
};
export type Lml2Inspection = {
  header: Lml2Header;
  frame: Lml2FramePosition;
};

function decimalBigInt(value: string, description: string): bigint {
  requireProof(
    typeof value === 'string' && decimalPattern.test(value),
    `malformed ${description}: ${value}`,
  );
  return BigInt(value);
}

class LogReader {
  offset: number;
  private current = new Uint8Array(0) as Uint8Array<ArrayBufferLike>;
  private index = 0;
  private readonly iterator;

  constructor(
    chunks: AsyncIterable<Uint8Array>,
    private readonly end: number,
    start: number,
  ) {
    this.iterator = chunks[Symbol.asyncIterator]();
    this.offset = start;
  }

  async consume(
    size: number,
    visitor: (bytes: Uint8Array) => void,
  ): Promise<void> {
    requireProof(
      size <= this.end - this.offset,
      `partial native record at ${this.offset}`,
    );
    while (size > 0) {
      if (this.index === this.current.length) {
        const next = await this.iterator.next();
        requireProof(
          !next.done && next.value.length > 0,
          `missing native bytes at ${this.offset}`,
        );
        this.current = next.value;
        this.index = 0;
      }
      const take = Math.min(size, this.current.length - this.index);
      visitor(this.current.subarray(this.index, this.index + take));
      this.index += take;
      this.offset += take;
      size -= take;
    }
  }

  async fixed(size: number): Promise<Uint8Array<ArrayBuffer>> {
    const bytes = new Uint8Array(size);
    let filled = 0;
    await this.consume(size, (part) => {
      bytes.set(part, filled);
      filled += part.length;
    });
    return bytes;
  }

  async finish(): Promise<void> {
    const exhausted = this.index === this.current.length &&
      (await this.iterator.next()).done;
    requireProof(exhausted, 'unexpected bytes beyond selected cut');
  }

  async close(): Promise<void> {
    await this.iterator.return?.();
  }
}

function inspectHeader(
  bytes: Uint8Array<ArrayBuffer>,
): { header: Lml2Header; crc: number } {
  const fields = new DataView(bytes.buffer);
  requireProof(
    fields.getUint32(0, true) === 0x4c4d4c32,
    'bad native log magic',
  );
  requireProof(bytes[4] === 2, `unsupported native log version ${bytes[4]}`);
  requireProof(
    bytes[5] === 0 && fields.getUint16(6, true) === HEADER_BYTES,
    'unsupported native header layout',
  );
  requireProof(
    bytes.subarray(16, 52).every((byte) => byte === 0),
    'nonzero native reserved header bytes',
  );
  const sha256 = sha256Hex(bytes);
  const storedCrc = fields.getUint32(52, true);
  fields.setUint32(52, 0, true);
  requireProof(crc32c(bytes) === storedCrc, 'native header checksum mismatch');
  const salt = fields.getBigUint64(8, true).toString(16).padStart(16, '0');
  return {
    header: { version: 2, salt, sha256 },
    crc: crc32c(bytes.subarray(8, 16)),
  };
}

async function readVarint(
  read: (size: number) => Promise<Uint8Array>,
): Promise<bigint> {
  let value = 0n;
  for (let index = 0; index < 9; index++) {
    const byte = (await read(1))[0];
    if (index === 8) {
      requireProof((value >> 48n) !== 0n, 'malformed SQLite varint');
      return (value << 8n) | BigInt(byte);
    }
    value = (value << 7n) | BigInt(byte & 127);
    if (byte < 128) return value;
  }
  throw new Error('unreachable SQLite varint state');
}

async function inspectFrame(reader: LogReader, end: number, previous: number) {
  const fieldsBytes = await reader.fixed(FRAME_HEADER_BYTES);
  const fields = new DataView(fieldsBytes.buffer);
  requireProof(
    fields.getUint32(0, true) === 0x5854564d,
    'unsupported native frame magic',
  );
  const payloadSize = fields.getBigUint64(4, true);
  const opCount = fields.getUint32(12, true);
  const commit = fields.getBigUint64(16, true);
  requireProof(
    payloadSize <= BigInt(end - reader.offset - TRAILER_BYTES),
    'partial native frame payload/trailer',
  );
  requireProof(
    opCount > 0 && BigInt(opCount) * 7n <= payloadSize && commit > 0n,
    'bad native frame fields',
  );
  const payloadEnd = reader.offset + Number(payloadSize);
  let crc = crc32c(fieldsBytes, previous);
  const updateCrc = (bytes: Uint8Array) => {
    crc = crc32c(bytes, crc);
  };
  const readPayload = async (size: number) => {
    requireProof(
      size <= payloadEnd - reader.offset,
      'native operation exceeds its frame payload',
    );
    const bytes = await reader.fixed(size);
    updateCrc(bytes);
    return bytes;
  };
  for (let index = 0; index < opCount; index++) {
    const op = await readPayload(6);
    const [tag, flags] = op;
    const table = new DataView(op.buffer).getInt32(2, true);
    requireProof(
      (tag <= 3 && flags <= 1 && table < 0) ||
        (tag === 4 && flags === 0 && table === 0),
      'unsupported native operation tag, flags or table id',
    );
    const length = await readVarint(readPayload);
    requireProof(
      length <= BigInt(payloadEnd - reader.offset),
      'bad native operation length',
    );
    const opEnd = reader.offset + Number(length);
    if (tag <= 1) {
      await readVarint((size) => {
        requireProof(
          size <= opEnd - reader.offset,
          'native table operation has no complete rowid',
        );
        return readPayload(size);
      });
    }
    if (tag === 4) {
      requireProof(
        length === 100n,
        'bad native database header operation length',
      );
      const magic = await readPayload(16);
      requireProof(
        new TextDecoder().decode(magic) === 'SQLite format 3\0',
        'bad SQLite header operation magic',
      );
    }
    await reader.consume(opEnd - reader.offset, updateCrc);
  }
  requireProof(
    reader.offset === payloadEnd,
    'native frame operation count leaves payload bytes',
  );
  const trailer = new DataView((await reader.fixed(TRAILER_BYTES)).buffer);
  requireProof(
    trailer.getUint32(4, true) === 0x4554564d,
    'bad native trailer magic',
  );
  requireProof(
    trailer.getUint32(0, true) === crc,
    'native frame chained checksum mismatch',
  );
  return { commit, crc };
}

// The caller supplies only the immutable, known-committed range. This parser
// accepts exactly that range, even when a header, varint or frame spans chunks.
export async function inspectLml2Log(
  chunks: AsyncIterable<Uint8Array>,
  end: number,
  floor: string,
  prior?: Lml2Inspection,
): Promise<Lml2Inspection> {
  const durableFloor = decimalBigInt(floor, 'native durable generation floor');
  const start = prior?.frame.offset ?? 0;
  requireProof(
    Number.isSafeInteger(end) && end > start,
    'missing or empty native log suffix',
  );
  if (prior) {
    decimalBigInt(prior.frame.firstCommit, 'native prior first commit');
    decimalBigInt(prior.frame.lastCommit, 'native prior last commit');
  }
  const reader = new LogReader(chunks, end, start);
  try {
    const seed = prior
      ? { header: prior.header, crc: prior.frame.crc }
      : inspectHeader(await reader.fixed(HEADER_BYTES));
    let { crc } = seed;
    let count = prior?.frame.count ?? 0;
    let firstCommit = prior?.frame.firstCommit;
    let lastCommit = '';
    let maximum = prior
      ? decimalBigInt(prior.frame.maxCommit, 'native prior maximum commit')
      : durableFloor;
    let maxFrameBytes = prior?.frame.maxFrameBytes ?? 0;
    while (reader.offset < end) {
      const frameStart = reader.offset;
      const inspected = await inspectFrame(reader, end, crc);
      requireProof(
        inspected.commit > durableFloor,
        'native frame falls at or below durable generation floor',
      );
      crc = inspected.crc;
      count++;
      lastCommit = inspected.commit.toString();
      firstCommit ??= lastCommit;
      if (inspected.commit > maximum) maximum = inspected.commit;
      maxFrameBytes = Math.max(maxFrameBytes, reader.offset - frameStart);
    }
    requireProof(
      firstCommit && lastCommit,
      'native cut does not contain a complete frame',
    );
    await reader.finish();
    return {
      header: seed.header,
      frame: {
        offset: end,
        count,
        firstCommit,
        lastCommit,
        maxCommit: maximum.toString(),
        maxFrameBytes,
        crc,
      },
    };
  } finally {
    await reader.close();
  }
}

export async function* fileRange(
  path: string,
  start: number,
  end: number,
  bound = CHUNK_BYTES,
): AsyncGenerator<Uint8Array> {
  using file = await Deno.open(path, { read: true });
  await file.seek(start, Deno.SeekMode.Start);
  while (start < end) {
    const chunk = new Uint8Array(Math.min(bound, end - start));
    let filled = 0;
    while (filled < chunk.length) {
      const read = await file.read(chunk.subarray(filled));
      requireProof(read, `short file range: ${path} at ${start + filled}`);
      filled += read;
    }
    start += chunk.length;
    yield chunk;
  }
}

export async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (
    const chunk of fileRange(path, 0, (await Deno.stat(path)).size, 128 * 1024)
  ) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}
