import { Button } from './Button.tsx';

export function Toggle(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange(checked: boolean): void;
}) {
  return (
    <Button
      class='toggle'
      role='switch'
      aria-label={props.label}
      aria-checked={props.checked ? 'true' : 'false'}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    >
      <span class='toggle__track' aria-hidden='true' />
      <span>{props.checked ? 'On' : 'Off'}</span>
    </Button>
  );
}
