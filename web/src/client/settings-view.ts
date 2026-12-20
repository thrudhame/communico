import { AdminRequestError } from '../protocol/errors.ts';
import type { SettingsView, SettingValue } from '../protocol/types.ts';
import type { AdminApi } from './api.ts';
import {
  createSettingsStore,
  type SettingsDiff,
  type SettingsTextEdit,
} from './settings.ts';

type SettingsNotice = {
  message: string;
  problems?: string[];
  key?: string;
  rejectedReload?: boolean;
};
export type SettingsState = {
  view: SettingsView | null;
  diff: readonly SettingsDiff[];
  textEdits: ReadonlyMap<string, SettingsTextEdit>;
  request?: 'refresh' | 'reload' | 'save';
  conflict?: SettingsNotice;
  error?: SettingsNotice;
  refreshError?: string;
};

function requestNotice(
  error: unknown,
  explain: (error: unknown) => string,
): SettingsNotice {
  if (!(error instanceof AdminRequestError)) return { message: explain(error) };
  const { key, problems } = error.details ?? {};
  return {
    message: explain(error),
    key: error.code === 'admin_self_lockout'
      ? 'admin.users'
      : typeof key === 'string'
      ? key
      : undefined,
    problems: Array.isArray(problems)
      ? problems.filter((problem): problem is string =>
        typeof problem === 'string'
      )
      : undefined,
  };
}

export function createSettingsView(
  api: AdminApi,
  publish: (state: SettingsState) => void,
  explain: (error: unknown) => string,
) {
  const store = createSettingsStore(api);
  let scope = new AbortController();
  let active = false;
  let invalidated = false;
  let conflict: SettingsNotice | undefined;
  let error: SettingsNotice | undefined;
  let refreshError: string | undefined;

  function update() {
    publish({
      view: store.view,
      diff: store.diff(),
      textEdits: store.textEdits,
      request: store.request,
      conflict,
      error,
      refreshError,
    });
  }

  function noteConflict(conflictingKeys: string[], staleSave = false) {
    if (!conflictingKeys.length && !staleSave) return;
    const problems = [
      ...new Set([
        ...(conflict?.problems ?? []),
        ...conflictingKeys,
      ]),
    ];
    conflict = {
      message: problems.length
        ? 'Settings changed on the server. These edits conflicted and were removed. Review the remaining changes before saving.'
        : 'Settings changed on the server. The latest view is loaded; review your changes before saving again.',
      problems,
    };
  }

  async function run(action: NonNullable<SettingsState['request']>) {
    const signal = scope.signal;
    invalidated = false;
    if (action !== 'refresh') error = undefined;
    try {
      const job = store[action](signal);
      update();
      const result = await job;
      if (signal.aborted) return;
      refreshError = undefined;
      if (store.view?.lastReloadError && error?.rejectedReload) {
        error = undefined;
      }
      if ('conflictingKeys' in result) {
        noteConflict(result.conflictingKeys, action === 'save');
      } else if (result.status === 'saved') conflict = undefined;
    } catch (cause) {
      if (signal.aborted) return;
      if (action === 'refresh') refreshError = explain(cause);
      else {
        error = requestNotice(cause, explain);
        if (cause instanceof AdminRequestError) {
          error.rejectedReload = action === 'reload' &&
            cause.code === 'invalid_config';
          if (cause.code === 'env_overridden' && error.key) {
            store.unstage(error.key);
          }
          if (
            action === 'reload' || cause.code === 'env_overridden' ||
            cause.code === 'reload_failed'
          ) {
            invalidated = true;
          }
        }
      }
    } finally {
      if (!signal.aborted) {
        update();
        if (invalidated) refresh();
      }
    }
  }

  function refresh() {
    if (!active) return;
    if (store.request) invalidated = true;
    else void run('refresh');
  }

  function start() {
    active = true;
    refresh();
  }

  function stop() {
    active = false;
    invalidated = false;
  }

  function clear() {
    stop();
    scope.abort();
    scope = new AbortController();
    store.clear();
    conflict = error = refreshError = undefined;
    update();
  }

  function stage(key: string, value: SettingValue | null) {
    store.stage(key, value);
    update();
  }

  function stageText(key: string, text: string) {
    store.stageText(key, text);
    update();
  }

  function undo(key: string) {
    store.unstage(key);
    update();
  }

  function discard() {
    store.discard();
    conflict = error = undefined;
    update();
  }

  function save() {
    if (active && !store.request) return run('save');
  }

  function reload() {
    if (active && !store.request) return run('reload');
  }

  return {
    start,
    stop,
    clear,
    refresh,
    stage,
    stageText,
    undo,
    discard,
    save,
    reload,
  };
}
