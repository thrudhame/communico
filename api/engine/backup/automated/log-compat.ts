import { type BuildInfo, checkBuildInfo } from '#engine/store/build.ts';

const sha256Pattern = /^[0-9a-f]{64}$/;
const compatFields = new Set([
  'turso_rev',
  'patches',
  'lmlVersion',
  'librarySha256',
]);

export type ArchiveBuildCompat = {
  turso_rev: string;
  patches: string[];
  lmlVersion: 2;
  librarySha256?: string;
};

function requireCompat(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new Error(message);
}

function checkSha256(value: unknown, description: string): string {
  requireCompat(
    typeof value === 'string' && sha256Pattern.test(value),
    `${description} must be 64 lowercase hexadecimal characters`,
  );
  return value;
}

export function createArchiveBuildCompat(
  info: BuildInfo,
  librarySha256?: string,
): ArchiveBuildCompat {
  checkBuildInfo(info);
  const compat: ArchiveBuildCompat = {
    turso_rev: info.turso_rev,
    patches: [...info.patches],
    lmlVersion: 2,
  };
  if (librarySha256 !== undefined) {
    compat.librarySha256 = checkSha256(librarySha256, 'librarySha256');
  }
  return compat;
}

export function validateArchiveBuildCompat(
  value: unknown,
): ArchiveBuildCompat {
  requireCompat(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    'archive build compatibility must be an object',
  );
  const candidate = value as Record<string, unknown>;
  requireCompat(
    Object.keys(candidate).every((key) => compatFields.has(key)),
    'archive build compatibility has unknown fields',
  );
  requireCompat(
    typeof candidate.turso_rev === 'string' && candidate.turso_rev.length > 0,
    'archive build compatibility has an empty turso_rev',
  );
  requireCompat(
    Array.isArray(candidate.patches),
    'archive build compatibility patches must be a string array',
  );
  const patches = candidate.patches.map((patch) => {
    requireCompat(
      typeof patch === 'string',
      'archive build compatibility patches must be a string array',
    );
    return patch;
  });
  requireCompat(
    candidate.lmlVersion === 2,
    `archive LML version incompatible: ${candidate.lmlVersion}`,
  );
  const compat: ArchiveBuildCompat = {
    turso_rev: candidate.turso_rev,
    patches,
    lmlVersion: 2,
  };
  if (Object.prototype.hasOwnProperty.call(candidate, 'librarySha256')) {
    compat.librarySha256 = checkSha256(
      candidate.librarySha256,
      'archive build compatibility librarySha256',
    );
  }
  return compat;
}

export function assertArchiveBuildCompatible(
  recorded: { compat?: ArchiveBuildCompat; buildSha256?: string },
  current: { info: BuildInfo; librarySha256: string },
): void {
  checkBuildInfo(current.info);
  if (recorded.compat !== undefined) {
    const compat = validateArchiveBuildCompat(recorded.compat);
    requireCompat(
      compat.lmlVersion === 2,
      `archive LML version incompatible: ${compat.lmlVersion}`,
    );
    requireCompat(
      compat.turso_rev === current.info.turso_rev,
      `archive build incompatible: turso_rev ${compat.turso_rev} != ${current.info.turso_rev}`,
    );
    requireCompat(
      compat.patches.length === current.info.patches.length &&
        compat.patches.every((patch, index) =>
          patch === current.info.patches[index]
        ),
      'archive build incompatible: patches differ',
    );
    return;
  }
  requireCompat(
    recorded.buildSha256 !== undefined &&
      recorded.buildSha256 === current.librarySha256,
    'archive build differs',
  );
}
