import { theApp } from '#engine/app.ts';
import { localpartOf } from '#engine/ids.ts';
import type { Action, BackupRestoreRows } from '#engine/tenant/key-backup.ts';

export function backupVersion(
  user: string,
  action: Action,
  version?: string,
  body?: unknown,
) {
  return theApp().tenant.tx((tx) =>
    tx.keyBackup.version(localpartOf(user), action, version, body)
  );
}
export function backupKeys(
  user: string,
  action: Action,
  version: string | null,
  room?: string,
  session?: string,
  body?: unknown,
) {
  return theApp().tenant.tx((tx) =>
    tx.keyBackup.keys(localpartOf(user), action, version, room, session, body)
  );
}

export async function restoreBackupKeys(
  user: string,
  version: string | null,
  room: string | undefined,
  signal: AbortSignal,
) {
  if (version === null) return await backupKeys(user, 'get', version, room);
  const tenant = theApp().tenant;
  const account = localpartOf(user);
  const cut = await tenant.tx(async (tx) => {
    signal.throwIfAborted();
    const rows = await tx.keyBackup.restore(account, version, room);
    return rows === undefined
      ? {
        kind: 'json' as const,
        value: await tx.keyBackup.keys(account, 'get', version, room),
      }
      : { kind: 'rows' as const, value: rows };
  });
  signal.throwIfAborted();
  return cut.kind === 'json'
    ? cut.value
    : backupResponse(cut.value, room === undefined, signal);
}

function* encodeRestore(
  rows: BackupRestoreRows,
  whole: boolean,
): Generator<string, void> {
  let openRoom: string | undefined;
  let hasSession = false;
  yield whole ? '{"rooms":{' : '{"sessions":{';
  for (const row of rows) {
    const room = String(row.room_id);
    if (whole && room !== openRoom) {
      yield (openRoom === undefined ? '' : '}},') + JSON.stringify(room) +
        ':{"sessions":{';
      openRoom = room;
      hasSession = false;
    }
    yield (hasSession ? ',' : '') + JSON.stringify(String(row.session_id)) +
      ':' + String(row.payload);
    hasSession = true;
  }
  yield (openRoom === undefined ? '' : '}}') + '}}';
}

function backupResponse(
  rows: BackupRestoreRows,
  whole: boolean,
  signal: AbortSignal,
): Response {
  // Only the detached cut survives here, never a tenant capability. Encode
  // one chunk per pull instead of constructing a second full copy as bytes.
  let parts: Generator<string, void> | undefined = encodeRestore(rows, whole);
  const encoder = new TextEncoder();
  let abort: () => void;
  const release = () => {
    signal.removeEventListener('abort', abort);
    parts?.return();
    parts = undefined;
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        release();
        controller.error(signal.reason);
      };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    pull(controller) {
      const next = parts?.next();
      if (!next || next.done) {
        release();
        controller.close();
      } else controller.enqueue(encoder.encode(next.value));
    },
    cancel: release,
  }, { highWaterMark: 0 });
  return new Response(body, {
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}
