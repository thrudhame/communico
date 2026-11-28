import { theApp } from '#engine/app.ts';
import { localpartOf } from '#engine/ids.ts';
import type { Action } from '#engine/tenant/key-backup.ts';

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
  const pipe = new TransformStream<Uint8Array>();
  const writer = pipe.writable.getWriter();
  const response = Promise.withResolvers<
    Response | Awaited<ReturnType<typeof backupKeys>>
  >();
  let published = false;
  const abort = () => void writer.abort(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  void tenant.tx(async (tx) => {
    // The transaction runner may retry a failed native attempt, but never
    // replay bytes into a response already accepted by the HTTP consumer.
    if (published) throw new Error('backup restore cut interrupted');
    signal.throwIfAborted();
    const restore = await tx.keyBackup.restore(account, version, room);
    if (!restore) return await tx.keyBackup.keys(account, 'get', version, room);
    const encoder = new TextEncoder();
    for await (const part of restore) {
      if (!published) {
        published = true;
        response.resolve(
          new Response(pipe.readable, {
            headers: {
              'content-type': 'application/json',
              'cache-control': 'no-store',
            },
          }),
        );
      }
      await writer.write(encoder.encode(part));
    }
  }).then(async (value) => {
    if (published) await writer.close();
    else response.resolve(value!);
  }).catch((error) => {
    response.reject(error);
    void writer.abort(error).catch(() => undefined);
  }).finally(() => signal.removeEventListener('abort', abort));
  return await response.promise;
}
