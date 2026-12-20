import type { JSX } from '@solidjs/web';
import { createSignal, For, Show } from 'solid-js';
import type {
  OperationField,
  OperationMutation,
  OperationRead,
  OperationValues,
} from '../../client/operation-view.ts';
import { Button } from '../primitives/Button.tsx';
import { Icon, type IconName } from '../primitives/Icon.tsx';
import { Select } from '../primitives/Select.tsx';
import { Sheet } from '../primitives/Sheet.tsx';
import { StatusBanner } from '../primitives/StatusBanner.tsx';

type FormSubmit = SubmitEvent & { currentTarget: HTMLFormElement };

export function submitFields(event: FormSubmit): OperationValues {
  event.preventDefault();
  return Object.fromEntries(
    Array.from(
      new FormData(event.currentTarget),
      ([name, value]) => [name, String(value)],
    ),
  );
}

function DialogSelect(props: {
  field: Extract<OperationField, { type: 'select' }>;
  disabled?: boolean;
}) {
  const [value, setValue] = createSignal(props.field.options[0].value);
  return (
    <div class='operation-field'>
      <span>{props.field.label}</span>
      <Select
        name={props.field.name}
        label={props.field.label}
        options={props.field.options}
        value={value()}
        onChange={setValue}
        disabled={props.disabled}
      />
    </div>
  );
}

function DialogField(props: { field: OperationField; disabled?: boolean }) {
  const field = props.field;
  if (field.type === 'select') {
    return <DialogSelect field={field} disabled={props.disabled} />;
  }
  if (field.type === 'checkbox') {
    return (
      <label class='operation-check'>
        <input
          name={field.name}
          type='checkbox'
          checked={field.checked}
          disabled={props.disabled}
        />
        {field.label}
      </label>
    );
  }
  return (
    <label class='operation-field'>
      {field.label}
      {field.type === 'textarea'
        ? (
          <textarea
            name={field.name}
            class='operation-input'
            rows={3}
            disabled={props.disabled}
          />
        )
        : (
          <input
            name={field.name}
            class='operation-input'
            type={field.type ?? 'text'}
            autocomplete={field.type === 'password' ? 'new-password' : 'off'}
            required={field.required}
            min={field.min}
            max={field.max}
            step={field.type === 'number' && field.max === undefined
              ? 'any'
              : undefined}
            disabled={props.disabled}
          />
        )}
    </label>
  );
}

export function OperationDialog(props: {
  state: OperationMutation;
  onClose(): void;
  onSubmit(values: OperationValues): void;
}) {
  function submit(event: FormSubmit) {
    props.onSubmit(submitFields(event));
  }
  return (
    <Show when={props.state.dialog}>
      {(dialog) => (
        <Sheet
          title={dialog().title}
          busy={props.state.busy}
          onDismiss={props.onClose}
        >
          <form onSubmit={submit}>
            <div class='confirm-dialog__body operation-form'>
              <Show when={dialog().message}>
                <p>{dialog().message}</p>
              </Show>
              <For each={dialog().fields ?? []}>
                {(field) => (
                  <DialogField field={field} disabled={props.state.busy} />
                )}
              </For>
              <Show when={props.state.error}>
                <p class='operation-error' role='alert'>{props.state.error}</p>
              </Show>
            </div>
            <footer class='confirm-dialog__actions'>
              <Button disabled={props.state.busy} onClick={props.onClose}>
                Cancel
              </Button>
              <Button
                type='submit'
                variant={dialog().destructive ? 'danger' : 'primary'}
                disabled={props.state.busy}
              >
                {dialog().confirm ?? dialog().title}
              </Button>
            </footer>
          </form>
        </Sheet>
      )}
    </Show>
  );
}

export function ReadNotice(props: {
  state: OperationRead<unknown>;
  onRetry(): void;
}) {
  return (
    <>
      <Show when={props.state.loading && props.state.data === undefined}>
        <p class='operation-note' role='status'>Loading...</p>
      </Show>
      <Show when={props.state.error}>
        <StatusBanner>
          {props.state.error}{' '}
          <Button variant='link' onClick={() => props.onRetry()}>Retry</Button>
        </StatusBanner>
      </Show>
    </>
  );
}

export function OperationTabs<T extends string>(props: {
  labels: Readonly<Record<T, string>>;
  value: T;
  onChange(value: T): void;
  aside?: JSX.Element;
}) {
  const tabs = Object.keys(props.labels) as T[];
  return (
    <div class='operation-tabs'>
      <div class='operation-tabs__choices' role='group' aria-label='View'>
        <For each={tabs}>
          {(tab) => (
            <Button
              variant='link'
              aria-pressed={tab === props.value ? 'true' : 'false'}
              onClick={() => props.onChange(tab)}
            >
              {props.labels[tab]}
            </Button>
          )}
        </For>
      </div>
      {props.aside}
    </div>
  );
}

export function OperationCheck(props: {
  label: string;
  checked: boolean;
  onChange(value: boolean): void;
}) {
  return (
    <label class='operation-check'>
      <input
        type='checkbox'
        checked={props.checked}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
      />
      {props.label}
    </label>
  );
}

export function OperationPager(props: {
  label?: string;
  previous: boolean;
  next: boolean;
  onChange(direction: -1 | 1): void;
}) {
  return (
    <nav class='operation-pager' aria-label='Pagination'>
      <Show when={props.label}>
        <p>{props.label}</p>
      </Show>
      <Button disabled={!props.previous} onClick={() => props.onChange(-1)}>
        Previous
      </Button>
      <Button disabled={!props.next} onClick={() => props.onChange(1)}>
        Next
      </Button>
    </nav>
  );
}

export function OperationMark(props: { icon: IconName; square?: boolean }) {
  return (
    <span class={['operation-mark', props.square && 'operation-mark--square']}>
      <Icon name={props.icon} />
    </span>
  );
}

export function RowActions(props: {
  label: string;
  action: string;
  onAction(): void;
}) {
  let menu!: HTMLDetailsElement;
  function choose() {
    menu.open = false;
    props.onAction();
  }
  function closeOnBlur(event: FocusEvent) {
    if (
      event.relatedTarget instanceof Node && menu.contains(event.relatedTarget)
    ) return;
    menu.open = false;
  }
  return (
    <details ref={menu} class='row-actions' onFocusOut={closeOnBlur}>
      <summary class='button icon-button' aria-label={props.label}>
        <Icon name='more' />
      </summary>
      <Button variant='danger-link' onClick={choose}>{props.action}</Button>
    </details>
  );
}
