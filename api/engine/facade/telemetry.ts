// Optional Home hello fields only. Never run a capacity reconciliation or
// inspect the store tree on a link request.
import { statfs } from 'node:fs/promises';
import metadata from '#root/deno.json' with { type: 'json' };

type Space = { availableBytes: number; totalBytes: number };
export type FacadeTelemetry = {
  version?: string;
  disk?: Space & { ageMs: number };
};

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A bad optional field cannot reject a journal exchange or its sibling. */
export function telemetryOf(raw: unknown): FacadeTelemetry {
  const result: FacadeTelemetry = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  if (
    'version' in raw && typeof raw.version === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(raw.version)
  ) result.version = raw.version;
  const disk = 'disk' in raw && raw.disk;
  if (
    disk && typeof disk === 'object' && !Array.isArray(disk) &&
    'availableBytes' in disk && 'totalBytes' in disk && 'ageMs' in disk
  ) {
    const { availableBytes, totalBytes, ageMs } = disk;
    if (
      count(availableBytes) && count(totalBytes) &&
      availableBytes <= totalBytes && count(ageMs)
    ) result.disk = { availableBytes, totalBytes, ageMs };
  }
  return result;
}

async function storeSpace(directory: string): Promise<Space> {
  const { blocks, bsize, bavail } = await statfs(directory, { bigint: true });
  return {
    availableBytes: Number(bavail * bsize),
    totalBytes: Number(blocks * bsize),
  };
}

/** Cache failures too: a busy or unavailable volume must not fan out probes. */
export function facadeTelemetry(
  directory: string,
  intervalMs: () => number,
  read = storeSpace,
  now = () => performance.now(),
) {
  let sample: { at: number; space?: Space } | undefined;
  let pending: Promise<void> | undefined;
  async function sampleVolume() {
    try {
      const space = await read(directory);
      sample = { at: now(), space };
    } catch {
      sample = { at: now() };
    }
  }
  return async function telemetry(): Promise<FacadeTelemetry> {
    if (!sample || now() - sample.at >= intervalMs()) {
      await (pending ??= sampleVolume().finally(() => pending = undefined));
    }
    return telemetryOf({
      version: metadata.version,
      disk: sample?.space && {
        ...sample.space,
        ageMs: Math.floor(now() - sample.at),
      },
    });
  };
}
