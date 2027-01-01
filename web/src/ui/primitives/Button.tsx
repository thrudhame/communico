import type { JSX } from '@solidjs/web';
import { Icon, type IconName } from './Icon.tsx';

type ButtonProps =
  & Pick<
    JSX.ButtonHTMLAttributes<HTMLButtonElement>,
    | 'class'
    | 'children'
    | 'type'
    | 'role'
    | 'title'
    | 'disabled'
    | 'autofocus'
    | 'onClick'
    | 'aria-label'
    | 'aria-haspopup'
    | 'aria-expanded'
    | 'aria-checked'
    | 'aria-pressed'
  >
  & {
    variant?:
      | 'primary'
      | 'quiet'
      | 'outline'
      | 'link'
      | 'danger'
      | 'danger-link';
  };

export function Button(props: ButtonProps) {
  return (
    <button
      type={props.type ?? 'button'}
      role={props.role}
      title={props.title}
      disabled={props.disabled}
      autofocus={props.autofocus}
      onClick={props.onClick}
      aria-label={props['aria-label']}
      aria-haspopup={props['aria-haspopup']}
      aria-expanded={props['aria-expanded']}
      aria-checked={props['aria-checked']}
      aria-pressed={props['aria-pressed']}
      class={['button', `button--${props.variant ?? 'quiet'}`, props.class]}
    >
      {props.children}
    </button>
  );
}

export function IconButton(
  props: Pick<ButtonProps, 'class' | 'disabled' | 'onClick'> & {
    icon: IconName;
    label: string;
  },
) {
  return (
    <Button
      class={['icon-button', props.class]}
      aria-label={props.label}
      title={props.label}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <Icon name={props.icon} />
    </Button>
  );
}
