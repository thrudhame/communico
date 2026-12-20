import { AdminRequestError } from '../protocol/errors.ts';
import type {
  Setting,
  SettingApply,
  SettingsView,
  SettingValue,
} from '../protocol/types.ts';
import type { AdminApi } from './api.ts';

export type SettingsFilter = {
  query?: string;
  section?: string;
  apply?: SettingApply | 'all';
  overridesOnly?: boolean;
  pendingRestart?: boolean;
};

export function filterSettings(
  view: SettingsView,
  filter: SettingsFilter = {},
) {
  const words = (filter.query ?? '').toLowerCase().trim().split(/\s+/).filter(
    Boolean,
  );
  const pending = new Set(view.pendingRestart);
  return view.settings.filter(function matches(setting) {
    const searchable = `${setting.key} ${setting.description}`.toLowerCase();
    return (!filter.section || setting.section === filter.section) &&
      (!filter.apply || filter.apply === 'all' ||
        setting.apply === filter.apply) &&
      (!filter.overridesOnly || setting.savedSource !== 'defaults' ||
        setting.source !== 'defaults') &&
      (!filter.pendingRestart || pending.has(setting.key)) &&
      words.every((word) => searchable.includes(word));
  });
}

export function settingSections(view: SettingsView): string[] {
  return [...new Set(view.settings.map((setting) => setting.section))];
}

type DraftValue = SettingValue | null;
export type SettingsDiff =
  | { key: string; action: 'reset' | 'replace-secret' | 'clear-secret' }
  | { key: string; action: 'set'; value: SettingValue };
export type SettingsSave =
  | { status: 'unchanged' | 'saved'; view: SettingsView }
  | { status: 'conflict'; view: SettingsView; conflictingKeys: string[] };

function equalValue(a: DraftValue, b: DraftValue): boolean {
  if (a === b) return true;
  return Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length && a.every((item, index) => item === b[index]);
}

export function validateSetting(setting: Setting, value: DraftValue): void {
  if (setting.source === 'env' || setting.savedSource === 'env') {
    throw new TypeError(`${setting.key} is controlled by ${setting.env}`);
  }
  if (value === null) return;
  const wrong = new TypeError(`Expected ${setting.type} for ${setting.key}`);
  switch (setting.type) {
    case 'bool':
      if (typeof value !== 'boolean') throw wrong;
      return;
    case 'list':
      if (
        !Array.isArray(value) ||
        !value.every((item) => typeof item === 'string')
      ) throw wrong;
      return;
    case 'int':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw wrong;
      }
      if (
        (setting.min !== undefined && value < setting.min) ||
        (setting.max !== undefined && value > setting.max)
      ) throw new RangeError(`${setting.key} is outside its allowed range`);
      return;
    case 'string':
      if (typeof value !== 'string') throw wrong;
      if (setting.allowed && !setting.allowed.includes(value)) {
        throw new RangeError(`${setting.key} is not an allowed value`);
      }
  }
}

function isUnchanged(setting: Setting, value: DraftValue) {
  if (setting.secret && value === '') {
    return !setting.isSet && setting.savedSource === 'config';
  }
  if (value === null) return setting.savedSource === 'defaults';
  return !setting.secret && setting.savedSource === 'config' &&
    equalValue(setting.savedValue, value);
}

function describeEdit(setting: Setting, value: DraftValue): SettingsDiff {
  const { key } = setting;
  if (value === null) return { key, action: 'reset' };
  if (setting.secret) {
    return { key, action: value === '' ? 'clear-secret' : 'replace-secret' };
  }
  return { key, action: 'set', value };
}

function savedSettingChanged(
  before: Setting,
  after: Setting,
  changedRevision: boolean,
) {
  return before.savedSource !== after.savedSource ||
    after.source === 'env' ||
    (after.secret
      ? changedRevision || !before.secret || before.isSet !== after.isSet
      : !equalValue(before.savedValue, after.savedValue));
}

export function createSettingsStore(api: AdminApi) {
  let view: SettingsView | null = null;
  let leaves = new Map<string, Setting>();
  let busy = false;
  let generation = 0;
  const draft = new Map<string, DraftValue>();

  function apply(next: SettingsView) {
    const previous = leaves;
    const changedRevision = view?.revision !== next.revision;
    const conflictingKeys: string[] = [];
    view = next;
    leaves = new Map(next.settings.map((setting) => [setting.key, setting]));
    for (const [key, value] of draft) {
      const before = previous.get(key)!;
      const after = leaves.get(key);
      if (!after || savedSettingChanged(before, after, changedRevision)) {
        // The wire masks secrets, so a changed revision cannot prove that a
        // staged secret is still based on the saved one. Require fresh intent.
        draft.delete(key);
        conflictingKeys.push(key);
      } else if (isUnchanged(after, value)) draft.delete(key);
    }
    return conflictingKeys;
  }

  function checkIdle() {
    if (busy) throw new Error('A settings request is already in progress');
  }

  function stage(key: string, value: DraftValue) {
    checkIdle();
    const setting = leaves.get(key);
    if (!setting) throw new TypeError(`Unknown configuration leaf: ${key}`);
    validateSetting(setting, value);
    if (isUnchanged(setting, value)) draft.delete(key);
    else {draft.set(
        key,
        value && typeof value === 'object' ? Object.freeze([...value]) : value,
      );}
  }

  function unstage(key: string) {
    checkIdle();
    draft.delete(key);
  }

  function diff(): SettingsDiff[] {
    return [...draft].map(([key, value]) =>
      describeEdit(leaves.get(key)!, value)
    );
  }

  async function refresh(signal?: AbortSignal) {
    return await readView('GET /config', signal);
  }

  async function reload(signal?: AbortSignal) {
    return await readView('POST /config/reload', signal);
  }

  function ensureCurrent(current: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (current !== generation) {
      throw new DOMException('Settings were cleared', 'AbortError');
    }
  }

  async function readView(
    route: 'GET /config' | 'POST /config/reload',
    signal?: AbortSignal,
  ) {
    checkIdle();
    const current = generation;
    busy = true;
    try {
      const next = await api.request(route, { signal });
      ensureCurrent(current, signal);
      return { view: next, conflictingKeys: apply(next) };
    } finally {
      if (current === generation) busy = false;
    }
  }

  async function save(signal?: AbortSignal): Promise<SettingsSave> {
    checkIdle();
    if (!view) throw new Error('Load settings before saving');
    if (!draft.size) return { status: 'unchanged', view };
    const current = generation;
    busy = true;
    try {
      const next = await api.request('PATCH /config', {
        body: {
          expectedRevision: view.revision,
          changes: Object.fromEntries(draft),
        },
        signal,
      });
      ensureCurrent(current, signal);
      draft.clear();
      apply(next);
      return { status: 'saved', view: next };
    } catch (error) {
      ensureCurrent(current, signal);
      if (
        !(error instanceof AdminRequestError &&
          error.status === 409 && error.code === 'config_conflict')
      ) throw error;
      const next = await api.request('GET /config', { signal });
      ensureCurrent(current, signal);
      return { status: 'conflict', view: next, conflictingKeys: apply(next) };
    } finally {
      if (current === generation) busy = false;
    }
  }

  function clear() {
    generation++;
    busy = false;
    draft.clear();
    leaves.clear();
    view = null;
  }

  return {
    get view() {
      return view;
    },
    get busy() {
      return busy;
    },
    stage,
    unstage,
    diff,
    refresh,
    reload,
    save,
    clear,
  };
}
