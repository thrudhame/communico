import { For } from 'solid-js';
import { Icon } from './Icon.tsx';

export function Select(props: {
  label: string;
  options: readonly { value: string; label: string }[];
  value: string;
  disabled?: boolean;
  name?: string;
  onChange(value: string): void;
}) {
  function changed(event: Event & { currentTarget: HTMLSelectElement }) {
    props.onChange(event.currentTarget.value);
  }

  return (
    <label class='select'>
      <span class='select__label' aria-hidden='true'>
        {props.options.find((option) => option.value === props.value)?.label ??
          props.label}
      </span>
      <span class='select__chevron'>
        <Icon name='chevronDown' />
      </span>
      <select
        name={props.name}
        aria-label={props.label}
        disabled={props.disabled}
        onChange={changed}
      >
        <For each={props.options}>
          {(option) => (
            <option
              value={option.value}
              selected={option.value === props.value}
            >
              {option.label}
            </option>
          )}
        </For>
      </select>
    </label>
  );
}
