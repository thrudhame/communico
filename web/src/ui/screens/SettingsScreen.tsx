import { createMemo, createSignal, For, Show } from 'solid-js';
import type { AdminRoute } from '../../client/navigation.ts';
import {
  featuredSettings,
  formatSettingEdit,
  formatSettingValue,
  sectionLabel,
  settingLabel,
} from '../../client/settings-presentation.ts';
import {
  filterSettings,
  settingSections,
  type SettingsFilter,
  topLevelSection,
} from '../../client/settings.ts';
import type {
  createSettingsView,
  SettingsState,
} from '../../client/settings-view.ts';
import type { Setting } from '../../protocol/types.ts';
import { applyLabels, SettingControl } from '../components/SettingControl.tsx';
import { Button } from '../primitives/Button.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Select } from '../primitives/Select.tsx';
import { StatusBanner } from '../primitives/StatusBanner.tsx';
import { ScreenTitle } from './ScreenTitle.tsx';

const modes = ['all', 'live', 'restart', 'unused'] as const;

function RestartNotice(props: { settings: readonly Setting[] }) {
  return (
    <StatusBanner>
      <strong>Restart required.</strong>{' '}
      <For each={props.settings}>
        {(setting) => (
          <span class='settings-restart__item'>
            {settingLabel(setting)}{' '}
            (<code>{setting.key}</code>) will change from{' '}
            {formatSettingValue(setting.value)} to{' '}
            {formatSettingValue(setting.savedValue)}.
          </span>
        )}
      </For>
    </StatusBanner>
  );
}

function ProblemsNotice(props: {
  message: string;
  problems?: readonly string[];
  key?: string;
}) {
  return (
    <StatusBanner>
      <strong>{props.message}</strong>{' '}
      <Show when={props.key}>
        <code>{props.key}</code>
      </Show>
      <Show when={props.problems?.length}>
        <ul class='settings-problems'>
          <For each={props.problems}>{(problem) => <li>{problem}</li>}</For>
        </ul>
      </Show>
    </StatusBanner>
  );
}

export function SettingsScreen(props: {
  state: SettingsState;
  route: AdminRoute;
  actions: ReturnType<typeof createSettingsView>;
  onRoute(route: AdminRoute): void;
}) {
  const [query, setQuery] = createSignal('');
  const [apply, setApply] = createSignal<SettingsFilter['apply']>('all');
  const [overrides, setOverrides] = createSignal(false);
  const view = () => props.state.view;
  const request = () => props.state.request;
  const busy = () => request() === 'save' || request() === 'reload';
  const pendingOnly = () => props.route.filter === 'pending';
  const sections = createMemo(() => view() ? settingSections(view()!) : []);
  const section = () => {
    const value = topLevelSection(props.route.section ?? '');
    return sections().includes(value) ? value : '';
  };
  const options = createMemo(() => [
    { value: '', label: 'All sections' },
    ...sections().map((name) => ({ value: name, label: sectionLabel(name) })),
  ]);
  const byKey = createMemo(() =>
    new Map(
      view()?.settings.map((setting) => [setting.key, setting]),
    )
  );
  const pending = () =>
    (view()?.pendingRestart ?? [])
      .map((key) => byKey().get(key))
      .filter((setting): setting is Setting => !!setting);
  const groups = createMemo(() => {
    if (!view()) return [];
    const filtered = filterSettings(view()!, {
      section: section(),
      apply: apply(),
      query: query(),
      overridesOnly: overrides(),
      pendingRestart: pendingOnly(),
    });
    const bySection = Map.groupBy(
      filtered,
      (setting) => topLevelSection(setting.section),
    );
    return sections().flatMap((name) => {
      const settings = bySection.get(name);
      return settings ? [{ name, settings: featuredSettings(settings) }] : [];
    });
  });
  const edits = createMemo(() =>
    new Map(
      props.state.diff.map((edit) => [edit.key, edit]),
    )
  );
  const invalid = () =>
    [...props.state.textEdits.values()]
      .flatMap(({ error }) => error ? [error] : []);

  function changeSection(value: string) {
    props.onRoute({ ...props.route, section: value || undefined });
  }

  function togglePending() {
    props.onRoute({
      ...props.route,
      filter: pendingOnly() ? undefined : 'pending',
    });
  }

  function errorFor(key: string): string | undefined {
    if (props.state.error?.key === key) return props.state.error.message;
    return props.state.error?.problems?.find((problem) =>
      problem.includes(key)
    );
  }

  return (
    <div class='screen settings'>
      <ScreenTitle
        title='Settings'
        subtitle='communico.toml'
        aside={
          <Button
            class='settings-reload'
            disabled={!!request()}
            onClick={props.actions.reload}
          >
            <Icon name='reload' />
            {request() === 'reload' ? 'Reloading...' : 'Reload from file'}
          </Button>
        }
      />
      <Show when={view()?.lastReloadError}>
        {(error) => (
          <ProblemsNotice
            message='Could not reload communico.toml. The server kept its previous configuration.'
            problems={error().problems}
          />
        )}
      </Show>
      <Show when={props.state.error}>
        {(error) => (
          <ProblemsNotice
            message={error().rejectedReload
              ? 'Could not reload communico.toml.'
              : error().message}
            problems={error().problems}
            key={error().key}
          />
        )}
      </Show>
      <Show when={props.state.refreshError}>
        {(error) => (
          <StatusBanner>
            Could not refresh settings. {error()}{' '}
            <Button
              variant='link'
              disabled={!!request()}
              onClick={props.actions.refresh}
            >
              Retry
            </Button>
          </StatusBanner>
        )}
      </Show>
      <Show when={props.state.conflict}>
        {(conflict) => (
          <ProblemsNotice
            message={conflict().message}
            problems={conflict().problems}
          />
        )}
      </Show>
      <Show
        when={view()}
        fallback={
          <Show when={request()}>
            <p role='status'>Loading settings...</p>
          </Show>
        }
      >
        <div class='settings-filters' aria-label='Settings filters'>
          <div class='settings-filters__primary'>
            <Select
              label='Section'
              options={options()}
              value={section()}
              onChange={changeSection}
            />
            <div class='settings-modes' role='group' aria-label='Apply mode'>
              <For each={modes}>
                {(mode) => (
                  <button
                    type='button'
                    aria-pressed={apply() === mode ? 'true' : 'false'}
                    onClick={() => setApply(mode)}
                  >
                    {mode === 'all' ? 'All' : applyLabels[mode]}
                  </button>
                )}
              </For>
            </div>
          </div>
          <div class='settings-filters__secondary'>
            <input
              class='setting-input'
              type='search'
              aria-label='Search settings by key or description'
              placeholder='Search by key or description'
              value={query()}
              onInput={(
                event: InputEvent & { currentTarget: HTMLInputElement },
              ) => setQuery(event.currentTarget.value)}
            />
            <div class='settings-modes' role='group' aria-label='Setting state'>
              <button
                type='button'
                aria-pressed={overrides() ? 'true' : 'false'}
                onClick={() => setOverrides(!overrides())}
              >
                Overrides
              </button>
              <button
                type='button'
                aria-pressed={pendingOnly() ? 'true' : 'false'}
                onClick={togglePending}
              >
                Pending restart
              </button>
            </div>
          </div>
        </div>
        <Show when={view()?.restartRequired}>
          <RestartNotice settings={pending()} />
        </Show>
        <For
          each={groups()}
          keyed={(group) => group.name}
          fallback={<p>No settings match these filters.</p>}
        >
          {(group) => (
            <section
              class='settings-group'
              aria-label={sectionLabel(group().name)}
            >
              <Show when={!section()}>
                <h2>{sectionLabel(group().name)}</h2>
              </Show>
              <ul>
                <For each={group().settings} keyed={(setting) => setting.key}>
                  {(setting) => (
                    <>
                      <SettingControl
                        setting={setting()}
                        edit={edits().get(setting().key)}
                        textEdit={props.state.textEdits.get(setting().key)}
                        busy={busy()}
                        problem={errorFor(setting().key)}
                        onStage={props.actions.stage}
                        onText={props.actions.stageText}
                        onUndo={props.actions.undo}
                      />
                      <Show
                        when={setting().secret && group().settings.findLast(
                              (entry) => entry.secret,
                            )?.key === setting().key}
                      >
                        <li class='settings-secret-note'>
                          <Icon name='info' />{' '}
                          Saved secrets cannot be read back.
                        </li>
                      </Show>
                    </>
                  )}
                </For>
              </ul>
            </section>
          )}
        </For>
      </Show>
      <Show when={props.state.diff.length || invalid().length}>
        <section
          class='settings-review'
          aria-labelledby='settings-review-title'
        >
          <div class='settings-review__changes'>
            <h2 id='settings-review-title' role='status'>
              {props.state.diff.length} pending{' '}
              {props.state.diff.length === 1 ? 'change' : 'changes'}
            </h2>
            <ul>
              <For each={props.state.diff}>
                {(edit) => (
                  <li>
                    <code>{edit.key}</code>: {formatSettingEdit(edit)}
                  </li>
                )}
              </For>
              <For each={invalid()}>
                {(problem) => <li class='setting-problem'>{problem}</li>}
              </For>
            </ul>
          </div>
          <div class='settings-review__actions'>
            <Button disabled={busy()} onClick={props.actions.discard}>
              Discard
            </Button>
            <Button
              variant='primary'
              disabled={!!request() || !!invalid().length ||
                !props.state.diff.length}
              onClick={props.actions.save}
            >
              {request() === 'save' ? 'Saving...' : 'Save changes'}
            </Button>
          </div>
        </section>
      </Show>
    </div>
  );
}
