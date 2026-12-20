import type { JSX } from '@solidjs/web';
import { Show } from 'solid-js';
import { IconButton } from './Button.tsx';
import { Icon } from './Icon.tsx';

export function StatusBanner(props: {
  children: JSX.Element;
  tone?: 'info' | 'warning';
  dismissLabel?: string;
  busy?: boolean;
  onDismiss?(): void;
}) {
  return (
    <div
      role='status'
      class={['status-banner', `status-banner--${props.tone ?? 'warning'}`]}
    >
      <Icon name={props.tone === 'info' ? 'document' : 'warning'} />
      <div class='status-banner__message'>{props.children}</div>
      <Show when={props.onDismiss}>
        <IconButton
          icon='close'
          label={props.dismissLabel ?? 'Dismiss notice'}
          disabled={props.busy}
          onClick={props.onDismiss}
        />
      </Show>
    </div>
  );
}
