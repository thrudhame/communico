import { wasAppended } from './journal.ts';
import {
  type LinkRecord,
  type Stream,
  streamKey,
  streamOf,
} from './protocol.ts';

export type ExportResult =
  | LinkRecord
  | readonly LinkRecord[]
  | null
  | undefined;

/** An idempotent append may return a retained record. Only newly committed
 * records can wake the worker, and each changed stream needs one hint. */
export function notifyExportChange(
  result: ExportResult,
  changed: (streams: readonly Stream[]) => void,
): void {
  if (!result) return;
  const streams = new Map<string, Stream>();
  const records = 'sequence' in result ? [result] : result;
  for (const record of records) {
    if (wasAppended(record)) streams.set(streamKey(record), streamOf(record));
  }
  if (streams.size) changed([...streams.values()]);
}
