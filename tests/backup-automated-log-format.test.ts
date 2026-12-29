import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  CHUNK_BYTES,
  crc32c,
  fileDigest,
  fileRange,
  inspectLml2Log,
  type Lml2Inspection,
  sha256Hex,
} from '#engine/backup/automated/log-format.ts';
import {
  type ArchiveBuildCompat,
  assertArchiveBuildCompatible,
  createArchiveBuildCompat,
  validateArchiveBuildCompat,
} from '#engine/backup/automated/log-compat.ts';
import { type BuildInfo, EXPECTED_BUILD } from '#engine/store/build.ts';

const HEADER_BYTES = 56;
const FRAME_HEADER_BYTES = 24;
const FIRST_OPERATION = HEADER_BYTES + FRAME_HEADER_BYTES;

type FixtureOperation = {
  tag: number;
  flags?: number;
  table?: number;
  rowid?: bigint;
  encodedRowid?: Uint8Array;
  payload?: Uint8Array;
};

type EncodedFrame = {
  bytes: Uint8Array;
  crc: number;
};

type EncodedLog = {
  bytes: Uint8Array;
  cuts: number[];
  header: {
    salt: string;
    sha256: string;
    crc: number;
  };
  frames: EncodedFrame[];
};

function concat(...parts: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function pattern(size: number): Uint8Array {
  return Uint8Array.from(
    { length: size },
    (_, index) => (index * 37 + 19) % 256,
  );
}

function encodeVarint(input: bigint): Uint8Array {
  assert(input >= 0n && input <= 0xffffffffffffffffn);
  if (input > 0x00ffffffffffffffn) {
    const high = input >> 8n;
    const bytes = new Uint8Array(9);
    for (let index = 0; index < 8; index++) {
      const shift = BigInt((7 - index) * 7);
      bytes[index] = Number((high >> shift) & 0x7fn) | 0x80;
    }
    bytes[8] = Number(input & 0xffn);
    return bytes;
  }
  const groups = [Number(input & 0x7fn)];
  let value = input >> 7n;
  while (value > 0n) {
    groups.unshift(Number(value & 0x7fn));
    value >>= 7n;
  }
  return Uint8Array.from(
    groups.map((group, index) =>
      index === groups.length - 1 ? group : group | 0x80
    ),
  );
}

function sqliteHeader(): Uint8Array {
  const bytes = pattern(100);
  bytes.set(new TextEncoder().encode('SQLite format 3\0'));
  return bytes;
}

function encodeOperation(operation: FixtureOperation): Uint8Array {
  const payload = operation.payload ??
    (operation.tag === 4 ? sqliteHeader() : Uint8Array.of(7, 11, 13));
  const fields = new Uint8Array(6);
  const view = new DataView(fields.buffer);
  fields[0] = operation.tag;
  fields[1] = operation.flags ?? 0;
  view.setInt32(2, operation.table ?? (operation.tag === 4 ? 0 : -1), true);
  const rowid = operation.tag <= 1
    ? operation.encodedRowid ?? encodeVarint(operation.rowid ?? 1n)
    : new Uint8Array();
  return concat(
    fields,
    encodeVarint(BigInt(rowid.length + payload.length)),
    rowid,
    payload,
  );
}

function encodeFrame(
  commit: bigint,
  operations: FixtureOperation[],
  previousCrc: number,
): EncodedFrame {
  const payload = concat(...operations.map(encodeOperation));
  const fields = new Uint8Array(FRAME_HEADER_BYTES);
  const view = new DataView(fields.buffer);
  view.setUint32(0, 0x5854564d, true);
  view.setBigUint64(4, BigInt(payload.length), true);
  view.setUint32(12, operations.length, true);
  view.setBigUint64(16, commit, true);
  const crc = crc32c(payload, crc32c(fields, previousCrc));
  const trailer = new Uint8Array(8);
  const trailerView = new DataView(trailer.buffer);
  trailerView.setUint32(0, crc, true);
  trailerView.setUint32(4, 0x4554564d, true);
  return { bytes: concat(fields, payload, trailer), crc };
}

function encodeLog(
  frames: { commit: bigint; operations?: FixtureOperation[] }[],
  salt = 0x0123456789abcdefn,
): EncodedLog {
  const headerBytes = new Uint8Array(HEADER_BYTES);
  const headerView = new DataView(headerBytes.buffer);
  headerView.setUint32(0, 0x4c4d4c32, true);
  headerBytes[4] = 2;
  headerView.setUint16(6, HEADER_BYTES, true);
  headerView.setBigUint64(8, salt, true);
  headerView.setUint32(
    52,
    crc32c(headerBytes),
    true,
  );
  const header = {
    salt: salt.toString(16).padStart(16, '0'),
    sha256: sha256Hex(headerBytes),
    crc: crc32c(headerBytes.subarray(8, 16)),
  };
  const encodedFrames: EncodedFrame[] = [];
  const cuts: number[] = [];
  const parts: Uint8Array[] = [headerBytes];
  let previousCrc = header.crc;
  let offset = headerBytes.length;
  for (const frame of frames) {
    const encoded = encodeFrame(
      frame.commit,
      frame.operations ?? [{ tag: 2 }],
      previousCrc,
    );
    encodedFrames.push(encoded);
    parts.push(encoded.bytes);
    previousCrc = encoded.crc;
    offset += encoded.bytes.length;
    cuts.push(offset);
  }
  return {
    bytes: concat(...parts),
    cuts,
    header,
    frames: encodedFrames,
  };
}

async function* byteChunks(
  bytes: Uint8Array,
  chunkSize = CHUNK_BYTES,
): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    yield bytes.slice(offset, Math.min(offset + chunkSize, bytes.length));
  }
}

function inspectBytes(
  bytes: Uint8Array,
  end = bytes.length,
  floor = '0',
  chunkSize = CHUNK_BYTES,
  prior?: Lml2Inspection,
): Promise<Lml2Inspection> {
  return inspectLml2Log(
    byteChunks(bytes, chunkSize),
    end,
    floor,
    prior,
  );
}

function buildInfo(): BuildInfo {
  return {
    turso_version: '0.4.0',
    turso_rev: EXPECTED_BUILD.tursoRev,
    patches: [...EXPECTED_BUILD.patches],
    default_features: false,
    features: ['test'],
  };
}

const allOperations: FixtureOperation[] = [
  { tag: 0, flags: 0, table: -1, rowid: 0x80n },
  {
    tag: 1,
    flags: 1,
    table: -2,
    rowid: 0x1234n,
    payload: pattern(300),
  },
  { tag: 2, flags: 0, table: -3, payload: Uint8Array.of(21, 22) },
  { tag: 3, flags: 1, table: -4, payload: new Uint8Array() },
  { tag: 4 },
];

Deno.test('LML2 primitives: CRC32C chaining, SHA-256 and chunk size', () => {
  const bytes = new TextEncoder().encode('123456789');
  assertEquals(crc32c(bytes), 0xe3069283);
  assertEquals(
    crc32c(bytes.subarray(4), crc32c(bytes.subarray(0, 4))),
    crc32c(bytes),
  );
  assertEquals(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assertEquals(CHUNK_BYTES, 4096);
});

Deno.test('LML2 parser: single frame and every operation tag', async () => {
  const log = encodeLog([{ commit: 7n, operations: allOperations }]);
  const inspected = await inspectBytes(log.bytes, log.bytes.length, '6');
  assertEquals(inspected, {
    header: {
      version: 2,
      salt: log.header.salt,
      sha256: log.header.sha256,
    },
    frame: {
      offset: log.bytes.length,
      count: 1,
      firstCommit: '7',
      lastCommit: '7',
      maxCommit: '7',
      maxFrameBytes: log.frames[0].bytes.length,
      crc: log.frames[0].crc,
    },
  });
});

Deno.test('LML2 parser: multi-frame positions and nonmonotonic maximum', async () => {
  const log = encodeLog([
    { commit: 5n, operations: [{ tag: 0, rowid: 99n }] },
    { commit: 9n, operations: [{ tag: 4 }] },
    { commit: 7n, operations: [{ tag: 3, payload: pattern(140) }] },
  ]);
  const inspected = await inspectBytes(log.bytes, log.bytes.length, '4', 13);
  assertEquals(inspected.frame, {
    offset: log.bytes.length,
    count: 3,
    firstCommit: '5',
    lastCommit: '7',
    maxCommit: '9',
    maxFrameBytes: Math.max(...log.frames.map((frame) => frame.bytes.length)),
    crc: log.frames[2].crc,
  });
});

Deno.test('LML2 parser: incremental prior continuation across two suffixes', async () => {
  const log = encodeLog([
    { commit: 10n, operations: [{ tag: 0 }] },
    { commit: 12n, operations: allOperations },
    { commit: 15n, operations: [{ tag: 1, rowid: 0x80n }] },
  ]);
  const first = await inspectBytes(
    log.bytes.subarray(0, log.cuts[0]),
    log.cuts[0],
  );
  const second = await inspectBytes(
    log.bytes.subarray(log.cuts[0], log.cuts[1]),
    log.cuts[1],
    '0',
    7,
    first,
  );
  assertEquals(second.frame.count, 2);
  assertEquals(second.frame.firstCommit, '10');
  assertEquals(second.frame.lastCommit, '12');
  assertEquals(second.frame.maxCommit, '12');
  assertEquals(second.frame.offset, log.cuts[1]);
  assertEquals(second.header, first.header);

  const third = await inspectBytes(
    log.bytes.subarray(log.cuts[1]),
    log.cuts[2],
    '0',
    1,
    second,
  );
  assertEquals(third.frame, {
    offset: log.cuts[2],
    count: 3,
    firstCommit: '10',
    lastCommit: '15',
    maxCommit: '15',
    maxFrameBytes: Math.max(...log.frames.map((frame) => frame.bytes.length)),
    crc: log.frames[2].crc,
  });
});

Deno.test('LML2 parser: one-byte chunks cross headers, varints, frames and trailers', async () => {
  const log = encodeLog([
    { commit: 20n, operations: allOperations },
    {
      commit: 21n,
      operations: [{
        tag: 1,
        rowid: 0xfedcba9876543210n,
        payload: pattern(511),
      }],
    },
  ]);
  const inspected = await inspectBytes(log.bytes, log.bytes.length, '0', 1);
  assertEquals(inspected.frame.count, 2);
  assertEquals(inspected.frame.lastCommit, '21');
  assertEquals(inspected.frame.offset, log.bytes.length);
  assertEquals(inspected.frame.crc, log.frames[1].crc);
});

Deno.test('LML2 parser: a canonical nine-byte rowid is accepted', async () => {
  const rowid = 0xfedcba9876543210n;
  const log = encodeLog([{
    commit: 22n,
    operations: [{ tag: 1, rowid, payload: pattern(31) }],
  }]);
  const inspected = await inspectBytes(log.bytes);
  assertEquals(inspected.frame.count, 1);
  assertEquals(inspected.frame.lastCommit, '22');
});

Deno.test('LML2 parser: a noncanonical nine-byte rowid is rejected', async () => {
  const log = encodeLog([{
    commit: 23n,
    operations: [{
      tag: 1,
      encodedRowid: Uint8Array.from([
        0x80,
        0x80,
        0x80,
        0x80,
        0x80,
        0x80,
        0x80,
        0x80,
        0x00,
      ]),
    }],
  }]);
  await assertRejects(
    () => inspectBytes(log.bytes),
    Error,
    'malformed SQLite varint',
  );
});

const headerControls = [
  {
    name: 'bad magic',
    message: 'bad native log magic',
    mutate: (bytes: Uint8Array) => bytes[0] ^= 1,
  },
  {
    name: 'bad version',
    message: 'unsupported native log version',
    mutate: (bytes: Uint8Array) => bytes[4] = 1,
  },
  {
    name: 'bad header size',
    message: 'unsupported native header layout',
    mutate: (bytes: Uint8Array) =>
      new DataView(bytes.buffer).setUint16(6, 55, true),
  },
  {
    name: 'bad header flags',
    message: 'unsupported native header layout',
    mutate: (bytes: Uint8Array) => bytes[5] = 1,
  },
  {
    name: 'nonzero reserved bytes',
    message: 'nonzero native reserved header bytes',
    mutate: (bytes: Uint8Array) => bytes[16] = 1,
  },
  {
    name: 'bad header CRC',
    message: 'native header checksum mismatch',
    mutate: (bytes: Uint8Array) => bytes[52] ^= 1,
  },
];

for (const control of headerControls) {
  Deno.test(`LML2 parser rejects ${control.name}`, async () => {
    const bytes = encodeLog([{ commit: 1n }]).bytes.slice();
    control.mutate(bytes);
    await assertRejects(() => inspectBytes(bytes), Error, control.message);
  });
}

const frameControls = [
  {
    name: 'bad frame magic',
    message: 'unsupported native frame magic',
    mutate: (bytes: Uint8Array) => bytes[HEADER_BYTES] ^= 1,
  },
  {
    name: 'bad trailer magic',
    message: 'bad native trailer magic',
    mutate: (bytes: Uint8Array) => bytes[bytes.length - 4] ^= 1,
  },
  {
    name: 'bad chained CRC',
    message: 'native frame chained checksum mismatch',
    mutate: (bytes: Uint8Array) => bytes[bytes.length - 8] ^= 1,
  },
  {
    name: 'invalid operation tag',
    message: 'unsupported native operation tag, flags or table id',
    mutate: (bytes: Uint8Array) => bytes[FIRST_OPERATION] = 5,
  },
  {
    name: 'invalid operation flags',
    message: 'unsupported native operation tag, flags or table id',
    mutate: (bytes: Uint8Array) => bytes[FIRST_OPERATION + 1] = 2,
  },
  {
    name: 'invalid operation table',
    message: 'unsupported native operation tag, flags or table id',
    mutate: (bytes: Uint8Array) =>
      new DataView(bytes.buffer).setInt32(FIRST_OPERATION + 2, 0, true),
  },
];

for (const control of frameControls) {
  Deno.test(`LML2 parser rejects ${control.name}`, async () => {
    const bytes = encodeLog([{
      commit: 1n,
      operations: [{ tag: 0 }],
    }]).bytes.slice();
    control.mutate(bytes);
    await assertRejects(() => inspectBytes(bytes), Error, control.message);
  });
}

Deno.test('LML2 parser rejects invalid tag-4 flags and table', async () => {
  for (const operation of [{ tag: 4, flags: 1 }, { tag: 4, table: -1 }]) {
    const log = encodeLog([{ commit: 1n, operations: [operation] }]);
    await assertRejects(
      () => inspectBytes(log.bytes),
      Error,
      'unsupported native operation tag, flags or table id',
    );
  }
});

Deno.test('LML2 parser rejects bad tag-4 SQLite header length and magic', async () => {
  const short = encodeLog([{
    commit: 1n,
    operations: [{ tag: 4, payload: sqliteHeader().subarray(0, 99) }],
  }]);
  await assertRejects(
    () => inspectBytes(short.bytes),
    Error,
    'bad native database header operation length',
  );

  const badMagic = encodeLog([{ commit: 1n, operations: [{ tag: 4 }] }])
    .bytes.slice();
  badMagic[FIRST_OPERATION + 7] ^= 1;
  await assertRejects(
    () => inspectBytes(badMagic),
    Error,
    'bad SQLite header operation magic',
  );
});

Deno.test('LML2 parser rejects zero operations and zero commit', async () => {
  const noOperations = encodeLog([{ commit: 1n, operations: [] }]);
  await assertRejects(
    () => inspectBytes(noOperations.bytes),
    Error,
    'bad native frame fields',
  );
  const zeroCommit = encodeLog([{ commit: 0n }]);
  await assertRejects(
    () => inspectBytes(zeroCommit.bytes),
    Error,
    'bad native frame fields',
  );
});

Deno.test('LML2 parser rejects commits at or below the floor', async () => {
  const log = encodeLog([{ commit: 1n }]);
  for (const floor of ['1', '2']) {
    await assertRejects(
      () => inspectBytes(log.bytes, log.bytes.length, floor),
      Error,
      'native frame falls at or below durable generation floor',
    );
  }
});

Deno.test('LML2 parser rejects a truncated frame', async () => {
  const log = encodeLog([{ commit: 1n, operations: allOperations }]);
  const truncated = log.bytes.slice(0, log.bytes.length - 5);
  await assertRejects(
    () => inspectBytes(truncated),
    Error,
    'partial native frame payload/trailer',
  );
});

Deno.test('LML2 parser rejects bytes beyond the selected cut', async () => {
  const log = encodeLog([{ commit: 1n }]);
  const withTrailingByte = concat(log.bytes, Uint8Array.of(0));
  await assertRejects(
    () => inspectBytes(withTrailingByte, log.bytes.length),
    Error,
    'unexpected bytes beyond selected cut',
  );
});

Deno.test('LML2 parser rejects an empty suffix', async () => {
  await assertRejects(
    () => inspectBytes(new Uint8Array()),
    Error,
    'missing or empty native log suffix',
  );
});

Deno.test('LML2 parser rejects malformed floor and prior commit decimals', async () => {
  const log = encodeLog([{ commit: 2n }, { commit: 3n }]);
  const malformed = ['', '00', '01', '-1', '+1', ' 1', '1 ', '1.0', '1e2'];
  for (const floor of malformed) {
    const error = await assertRejects(() =>
      inspectBytes(log.bytes, log.cuts[0], floor)
    );
    assert(error instanceof Error);
    assert(
      error.message.startsWith('malformed native durable generation floor'),
    );
  }

  const first = await inspectBytes(
    log.bytes.subarray(0, log.cuts[0]),
    log.cuts[0],
  );
  for (const field of ['firstCommit', 'lastCommit', 'maxCommit'] as const) {
    const prior = structuredClone(first);
    prior.frame[field] = '02';
    const error = await assertRejects(() =>
      inspectBytes(
        log.bytes.subarray(log.cuts[0]),
        log.cuts[1],
        '0',
        CHUNK_BYTES,
        prior,
      )
    );
    assert(error instanceof Error);
    assert(error.message.startsWith('malformed native prior'));
  }
});

Deno.test('LML2 file helpers stream bounded ranges and digest whole files', async () => {
  const path = await Deno.makeTempFile({ prefix: 'lml2-file-helpers-' });
  try {
    const bytes = pattern(10000);
    await Deno.writeFile(path, bytes);
    const chunks: Uint8Array[] = [];
    for await (const chunk of fileRange(path, 123, 5000, 137)) {
      assert(chunk.length > 0 && chunk.length <= 137);
      chunks.push(chunk);
    }
    assertEquals(concat(...chunks), bytes.subarray(123, 5000));
    assertEquals(await fileDigest(path), sha256Hex(bytes));
  } finally {
    await Deno.remove(path);
  }
});

Deno.test('ArchiveBuildCompat: builder copies patches and validates its shape', () => {
  const info = buildInfo();
  const compat = createArchiveBuildCompat(info, 'a'.repeat(64));
  assertEquals(compat, {
    turso_rev: info.turso_rev,
    patches: info.patches,
    lmlVersion: 2,
    librarySha256: 'a'.repeat(64),
  });
  info.patches[0] = 'changed after creation';
  assertEquals(compat.patches, [...EXPECTED_BUILD.patches]);
  assertEquals(validateArchiveBuildCompat(compat), compat);
  assertEquals(
    validateArchiveBuildCompat({
      turso_rev: compat.turso_rev,
      patches: compat.patches,
      lmlVersion: 2,
    }),
    {
      turso_rev: compat.turso_rev,
      patches: compat.patches,
      lmlVersion: 2,
    },
  );
});

Deno.test('ArchiveBuildCompat: semantic match permits cross-build recovery', () => {
  const info = buildInfo();
  const compat = createArchiveBuildCompat(info, 'a'.repeat(64));
  assertArchiveBuildCompatible(
    { compat, buildSha256: 'not consulted' },
    { info, librarySha256: 'b'.repeat(64) },
  );
});

Deno.test('ArchiveBuildCompat: turso_rev and every patches difference reject', () => {
  const info = buildInfo();
  const compat = createArchiveBuildCompat(info);
  const incompatible: ArchiveBuildCompat[] = [
    { ...compat, turso_rev: 'different-revision' },
    {
      ...compat,
      patches: compat.patches.map((patch, index) =>
        index === 0 ? `${patch}-mutated` : patch
      ),
    },
    { ...compat, patches: [...compat.patches].reverse() },
    { ...compat, patches: [...compat.patches, 'extra-patch'] },
    { ...compat, patches: compat.patches.slice(1) },
  ];
  for (const recorded of incompatible) {
    assertThrows(
      () =>
        assertArchiveBuildCompatible(
          { compat: recorded },
          { info, librarySha256: 'a'.repeat(64) },
        ),
      Error,
      'archive build incompatible',
    );
  }
});

Deno.test('ArchiveBuildCompat: malformed semantic records reject strictly', () => {
  const valid = createArchiveBuildCompat(buildInfo(), 'a'.repeat(64));
  const malformed: unknown[] = [
    null,
    [],
    'compat',
    { ...valid, unknown: true },
    { ...valid, turso_rev: '' },
    { ...valid, patches: 'not-an-array' },
    { ...valid, patches: [1] },
    { ...valid, lmlVersion: 1 },
    { ...valid, librarySha256: 'a'.repeat(63) },
    { ...valid, librarySha256: 'A'.repeat(64) },
    { ...valid, librarySha256: 'g'.repeat(64) },
    { ...valid, librarySha256: undefined },
    { turso_rev: valid.turso_rev, patches: valid.patches },
  ];
  for (const candidate of malformed) {
    assertThrows(() => validateArchiveBuildCompat(candidate), Error);
  }
  assertThrows(
    () => createArchiveBuildCompat(buildInfo(), 'not-a-sha256'),
    Error,
    '64 lowercase hexadecimal',
  );
  assertThrows(
    () =>
      assertArchiveBuildCompatible(
        {
          compat: { ...valid, lmlVersion: 1 } as unknown as ArchiveBuildCompat,
        },
        { info: buildInfo(), librarySha256: 'a'.repeat(64) },
      ),
    Error,
    'archive LML version incompatible',
  );
});

Deno.test('ArchiveBuildCompat: legacy exact hash fallback is fail-closed', () => {
  const info = buildInfo();
  const librarySha256 = 'a'.repeat(64);
  assertArchiveBuildCompatible(
    { buildSha256: librarySha256 },
    { info, librarySha256 },
  );
  assertThrows(
    () =>
      assertArchiveBuildCompatible(
        { buildSha256: 'b'.repeat(64) },
        { info, librarySha256 },
      ),
    Error,
    'archive build differs',
  );
  assertThrows(
    () => assertArchiveBuildCompatible({}, { info, librarySha256 }),
    Error,
    'archive build differs',
  );
});

Deno.test('ArchiveBuildCompat: current native build is always checked', () => {
  const info = { ...buildInfo(), turso_rev: 'wrong-current-revision' };
  assertThrows(
    () =>
      assertArchiveBuildCompatible(
        { buildSha256: 'a'.repeat(64) },
        { info, librarySha256: 'a'.repeat(64) },
      ),
    Error,
    'native library build mismatch',
  );
});
