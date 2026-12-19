import { configState, reloadConfig } from '#engine/config-reload.ts';
import { AdminError } from './protocol.ts';

export function reloadConfigOperation(body: Record<string, unknown>) {
  if (Object.keys(body).length) {
    throw new AdminError('BAD_REQUEST', 'config reload does not accept fields');
  }
  const result = reloadConfig();
  const { restartRequired, pendingRestart, lastReloadError } = configState();
  return { ...result, restartRequired, pendingRestart, lastReloadError };
}
