import { createSignal, Match, Show, Switch } from 'solid-js';
import {
  formatSettingValue,
  settingLabel,
  zeroMeansUnlimited,
} from '../../client/settings-presentation.ts';
import {
  equalSettingValue,
  formatSettingList,
  type SettingsDiff,
  type SettingsTextEdit,
} from '../../client/settings.ts';
import type { Setting, SettingValue } from '../../protocol/types.ts';
import { Button } from '../primitives/Button.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Select } from '../primitives/Select.tsx';
import { Sheet } from '../primitives/Sheet.tsx';
import { Toggle } from '../primitives/Toggle.tsx';

export const applyLabels = {
  live: 'Live',
  restart: 'Restart',
  unused: 'Unused',
} as const;

function SecretControl(props: {
  label: string;
  setting: Extract<Setting, { secret: true }>;
  edit?: SettingsDiff;
  disabled: boolean;
  locked: boolean;
  onStage(value: string): void;
}) {
  const [open, setOpen] = createSignal(false);
  const pending = () => props.edit?.action;
  const configured = () => props.setting.isSet;
  const action = () =>
    configured()
      ? 'Replace'
      : props.setting.key === 'turn.password'
      ? 'Set password'
      : 'Set secret';

  function stageSecret(
    event: SubmitEvent & { currentTarget: HTMLFormElement },
  ) {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get('replacement');
    if (typeof value !== 'string' || !value.length || props.disabled) return;
    props.onStage(value);
    setOpen(false);
  }

  return (
    <>
      <div class='setting-secret'>
        <div class='setting-secret__value'>
          <Show when={configured()}>
            <div class='setting-input setting-secret__mask' aria-hidden='true'>
              <Icon name='lock' />
              <span>{'\u2022'.repeat(11)}</span>
            </div>
          </Show>
          <p class='setting-caption'>
            {configured() ? 'Configured' : 'Not set'}
            <Show when={pending()}>
              {' / '}
              {pending() === 'replace-secret'
                ? 'Replace on save'
                : 'Clear on save'}
            </Show>
          </p>
        </div>
        <Show when={!props.locked}>
          <div class='setting-secret__actions'>
            <Button
              variant='link'
              disabled={props.disabled}
              onClick={() => setOpen(true)}
            >
              {action()}
            </Button>
            <Show when={configured() || pending() === 'replace-secret'}>
              <Button
                variant='danger-link'
                disabled={props.disabled}
                onClick={() => props.onStage('')}
              >
                Clear
              </Button>
            </Show>
          </div>
        </Show>
      </div>
      <Show when={open() && !props.locked}>
        <Sheet
          title={`${action()}: ${props.label}`}
          subtitle={props.setting.key}
          onDismiss={() => setOpen(false)}
        >
          <form class='setting-secret__form' onSubmit={stageSecret}>
            <label>
              New {props.label.toLowerCase()}
              <input
                class='setting-input'
                name='replacement'
                type='password'
                autocomplete='new-password'
                required
              />
            </label>
            <div class='confirm-dialog__actions'>
              <Button variant='quiet' onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type='submit' variant='primary' disabled={props.disabled}>
                Stage change
              </Button>
            </div>
          </form>
        </Sheet>
      </Show>
    </>
  );
}

export function SettingControl(props: {
  setting: Setting;
  edit?: SettingsDiff;
  textEdit?: SettingsTextEdit;
  busy: boolean;
  problem?: string;
  onStage(key: string, value: SettingValue | null): void;
  onText(key: string, text: string): void;
  onUndo(key: string): void;
}) {
  const label = () => settingLabel(props.setting);
  const description = () =>
    zeroMeansUnlimited(props.setting)
      ? props.setting.description.replace(/; 0 is unlimited\.$/, '.')
      : props.setting.description;
  const locked = () =>
    props.setting.source === 'env' || props.setting.savedSource === 'env';
  const disabled = () => props.busy || locked();
  const value = () =>
    props.edit?.action === 'set' ? props.edit.value : props.setting.savedValue;
  const reset = () => props.edit?.action === 'reset';
  const defaultInk = () =>
    props.setting.savedSource === 'defaults' && !locked() &&
    !props.edit && !props.textEdit?.error;
  const activeDiffers = () =>
    !props.setting.secret &&
    !equalSettingValue(props.setting.savedValue, props.setting.value);
  const text = () => {
    const item = value();
    return props.textEdit?.text ??
      (Array.isArray(item) ? formatSettingList(item) : String(item ?? ''));
  };
  const multiline = () =>
    props.setting.type === 'list' ||
    (typeof props.setting.savedValue === 'string' &&
      /[\r\n]/.test(props.setting.savedValue)) ||
    props.setting.key === 'wellknown.clientextra';
  const error = () => props.textEdit?.error ?? props.problem;
  const options = () =>
    (props.setting.allowed ?? []).map((value) => ({
      value,
      label: value,
    }));

  function stage(value: SettingValue | null) {
    props.onStage(props.setting.key, value);
  }

  function editText(
    event: InputEvent & {
      currentTarget: HTMLInputElement | HTMLTextAreaElement;
    },
  ) {
    props.onText(props.setting.key, event.currentTarget.value);
  }

  return (
    <li
      class={[
        'setting-row',
        props.setting.secret && 'setting-row--secret',
        error() && 'setting-row--invalid',
      ]}
      data-setting={props.setting.key}
    >
      <div class='setting-row__identity'>
        <h3>{label()}</h3>
        <code>{props.setting.key}</code>
        <Show when={description() !== `${label()}.`}>
          <p>{description()}</p>
        </Show>
        <Show when={props.setting.type === 'list'}>
          <p>
            One item per line. Use JSON quotes for an item containing line
            breaks.
          </p>
        </Show>
      </div>
      <p
        class={[
          'setting-row__apply',
          `setting-row__apply--${props.setting.apply}`,
        ]}
      >
        <span class='status-dot' aria-hidden='true' />
        {applyLabels[props.setting.apply]}
      </p>
      <div class='setting-row__editor'>
        <div class={defaultInk() ? 'setting-value--default' : undefined}>
          <Switch
            fallback={
              <div class='setting-scalar'>
                <input
                  class='setting-input'
                  aria-label={label()}
                  aria-invalid={error() ? 'true' : undefined}
                  type={props.setting.type === 'int' ? 'number' : 'text'}
                  min={props.setting.min}
                  max={props.setting.max}
                  step={props.setting.type === 'int' ? 1 : undefined}
                  value={text()}
                  disabled={disabled()}
                  onInput={editText}
                />
                <Show when={props.setting.unit}>
                  <span class='setting-scalar__unit'>{props.setting.unit}</span>
                </Show>
              </div>
            }
          >
            <Match when={reset()}>
              <p class='setting-input setting-row__reset'>Default on save</p>
            </Match>
            <Match when={props.setting.secret && props.setting}>
              {(secret) => (
                <SecretControl
                  label={label()}
                  setting={secret()}
                  edit={props.edit}
                  disabled={disabled()}
                  locked={locked()}
                  onStage={stage}
                />
              )}
            </Match>
            <Match when={props.setting.type === 'bool'}>
              <Toggle
                label={label()}
                checked={value() === true}
                disabled={disabled()}
                onChange={stage}
              />
            </Match>
            <Match when={props.setting.allowed}>
              <Select
                label={label()}
                options={options()}
                value={String(value())}
                disabled={disabled()}
                onChange={stage}
              />
            </Match>
            <Match when={multiline()}>
              <textarea
                class='setting-input setting-input--list'
                aria-label={label()}
                aria-invalid={error() ? 'true' : undefined}
                rows={2}
                value={text()}
                disabled={disabled()}
                onInput={editText}
              />
            </Match>
          </Switch>
        </div>
        <div class='setting-row__provenance setting-caption'>
          <Switch>
            <Match when={locked()}>
              <p class='setting-env'>
                <Icon name='lock' />
                <code>{props.setting.env}</code>
              </p>
            </Match>
            <Match when={props.edit || props.textEdit?.error}>
              <Button
                variant='link'
                disabled={props.busy}
                onClick={() => props.onUndo(props.setting.key)}
              >
                Undo edit
              </Button>
            </Match>
            <Match when={props.setting.savedSource === 'config'}>
              <Button
                variant='link'
                disabled={props.busy}
                onClick={() => stage(null)}
              >
                Reset to default
              </Button>
            </Match>
            <Match when={props.setting.savedSource === 'defaults'}>
              <p>Default</p>
            </Match>
          </Switch>
          <Show when={zeroMeansUnlimited(props.setting)}>
            <p>0 means unlimited</p>
          </Show>
          <Show when={activeDiffers()}>
            <p>Active: {formatSettingValue(props.setting.value)}</p>
          </Show>
          <Show when={error()}>
            <p class='setting-problem'>{error()}</p>
          </Show>
        </div>
      </div>
    </li>
  );
}
