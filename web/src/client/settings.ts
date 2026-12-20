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

export function topLevelSection(section: string): string {
  return section.split('.', 1)[0];
}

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
    return (!filter.section || setting.section === filter.section ||
      topLevelSection(setting.section) === filter.section) &&
      (!filter.apply || filter.apply === 'all' ||
        setting.apply === filter.apply) &&
      (!filter.overridesOnly || setting.savedSource !== 'defaults' ||
        setting.source !== 'defaults') &&
      (!filter.pendingRestart || pending.has(setting.key)) &&
      words.every((word) => searchable.includes(word));
  });
}

export function settingSections(view: SettingsView): string[] {
  return [
    ...new Set(
      view.settings.map((setting) => topLevelSection(setting.section)),
    ),
  ].sort();
}

type DraftValue = SettingValue | null;
export type SettingsTextEdit = { text: string; error?: string };
export type SettingsDiff =
  | { key: string; action: 'reset' | 'replace-secret' | 'clear-secret' }
  | { key: string; action: 'set'; value: SettingValue };
export type SettingsSave =
  | { status: 'unchanged' | 'saved'; view: SettingsView }
  | { status: 'conflict'; view: SettingsView; conflictingKeys: string[] };

export function equalSettingValue(a: DraftValue, b: DraftValue): boolean {
  if (a === b) return true;
  return Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length && a.every((item, index) => item === b[index]);
}

export function formatSettingList(items: readonly string[]): string {
  return items.map(function line(item) {
    // Keep ordinary values readable while making the line format reversible.
    return item.trimStart().startsWith('"') || /[\r\n]/.test(item) ||
        !item.trim()
      ? JSON.stringify(item)
      : item;
  }).join('\n');
}

function parseSettingList(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '').map(
    function item(line) {
      if (!line.trimStart().startsWith('"')) return line;
      const value: unknown = JSON.parse(line);
      if (typeof value === 'string') return value;
      throw new TypeError('Expected a quoted list item');
    },
  );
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
      ) {
        const bounds = [
          setting.min === undefined ? '' : `minimum ${setting.min}`,
          setting.max === undefined ? '' : `maximum ${setting.max}`,
        ].filter(Boolean).join(', ');
        throw new RangeError(
          `${setting.key}: Enter a whole number (${bounds}).`,
        );
      }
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
    equalSettingValue(setting.savedValue, value);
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
      : !equalSettingValue(before.savedValue, after.savedValue));
}

export function createSettingsStore(api: AdminApi) {
  let view: SettingsView | null = null;
  let leaves = new Map<string, Setting>();
  let request: 'refresh' | 'reload' | 'save' | undefined;
  let generation = 0;
  const draft = new Map<string, DraftValue>();
  const textEdits = new Map<string, SettingsTextEdit>();

  function apply(next: SettingsView) {
    const previous = leaves;
    const changedRevision = view?.revision !== next.revision;
    const conflictingKeys: string[] = [];
    view = next;
    leaves = new Map(next.settings.map((setting) => [setting.key, setting]));
    for (const key of new Set([...draft.keys(), ...textEdits.keys()])) {
      const before = previous.get(key)!;
      const after = leaves.get(key);
      if (!after || savedSettingChanged(before, after, changedRevision)) {
        // The wire masks secrets, so a changed revision cannot prove that a
        // staged secret is still based on the saved one. Require fresh intent.
        removeEdit(key);
        conflictingKeys.push(key);
      }
    }
    return conflictingKeys;
  }

  function checkIdle() {
    if (request) throw new Error('A settings request is already in progress');
  }

  function checkEditable() {
    if (request !== 'refresh') checkIdle();
  }

  function removeEdit(key: string) {
    draft.delete(key);
    textEdits.delete(key);
  }

  function stage(key: string, value: DraftValue) {
    checkEditable();
    const setting = leaves.get(key);
    if (!setting) throw new TypeError(`Unknown configuration leaf: ${key}`);
    validateSetting(setting, value);
    removeEdit(key);
    if (!isUnchanged(setting, value)) {
      draft.set(
        key,
        value && typeof value === 'object' ? Object.freeze([...value]) : value,
      );
    }
  }

  function stageText(key: string, text: string) {
    checkEditable();
    const setting = leaves.get(key);
    if (!setting || setting.secret || setting.type === 'bool') {
      throw new TypeError(`No text editor for ${key}`);
    }
    if (setting.source === 'env' || setting.savedSource === 'env') {
      throw new TypeError(`${key} is controlled by ${setting.env}`);
    }
    try {
      const value = setting.type === 'list'
        ? parseSettingList(text)
        : setting.type === 'int'
        ? (text.trim() ? Number(text) : NaN)
        : text;
      stage(key, value);
      textEdits.set(key, { text });
    } catch (error) {
      removeEdit(key);
      textEdits.set(key, {
        text,
        error: setting.type === 'list'
          ? `${key}: Check the quoted list item.`
          : setting.type === 'int' && error instanceof TypeError
          ? `${key}: Enter a whole number.`
          : (error as Error).message,
      });
    }
  }

  function unstage(key: string) {
    checkEditable();
    removeEdit(key);
  }

  function discard() {
    checkEditable();
    draft.clear();
    textEdits.clear();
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
    request = route === 'GET /config' ? 'refresh' : 'reload';
    try {
      const next = await api.request(route, { signal });
      ensureCurrent(current, signal);
      return { view: next, conflictingKeys: apply(next) };
    } finally {
      if (current === generation) request = undefined;
    }
  }

  async function save(signal?: AbortSignal): Promise<SettingsSave> {
    checkIdle();
    if (!view) throw new Error('Load settings before saving');
    if ([...textEdits.values()].some((edit) => edit.error)) {
      throw new Error('Correct invalid settings before saving');
    }
    if (!draft.size) return { status: 'unchanged', view };
    const current = generation;
    request = 'save';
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
      textEdits.clear();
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
      if (current === generation) request = undefined;
    }
  }

  function clear() {
    generation++;
    request = undefined;
    discard();
    leaves.clear();
    view = null;
  }

  return {
    get view() {
      return view;
    },
    get request() {
      return request;
    },
    get textEdits(): ReadonlyMap<string, SettingsTextEdit> {
      return new Map(textEdits);
    },
    stage,
    stageText,
    unstage,
    discard,
    diff,
    refresh,
    reload,
    save,
    clear,
  };
}
