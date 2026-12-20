import type { JSX } from '@solidjs/web';
import { createEffect, createUniqueId, onCleanup, Show } from 'solid-js';
import { IconButton } from './Button.tsx';

export function Sheet(props: {
  title: string;
  subtitle?: string;
  appearance?: 'detail' | 'plain';
  class?: string;
  busy?: boolean;
  onDismiss(): void;
  children: JSX.Element;
}) {
  const heading = createUniqueId();
  let dialog!: HTMLDialogElement;

  createEffect(() => true, function mount() {
    dialog.showModal();
  });
  onCleanup(function close() {
    dialog.close();
  });

  function dismiss() {
    if (!props.busy) props.onDismiss();
  }

  function cancel(event: Event) {
    event.preventDefault();
    dismiss();
  }

  function onBackdrop(
    event: MouseEvent & { currentTarget: HTMLDialogElement },
  ) {
    if (event.target !== event.currentTarget) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (
      event.clientX < left || event.clientX > right || event.clientY < top ||
      event.clientY > bottom
    ) {
      dismiss();
    }
  }

  return (
    <dialog
      ref={dialog}
      class={['sheet', `sheet--${props.appearance ?? 'plain'}`, props.class]}
      aria-labelledby={heading}
      onCancel={cancel}
      onMouseDown={onBackdrop}
    >
      <header class='sheet__title'>
        <h2 id={heading} tabindex={-1} autofocus>{props.title}</h2>
        <IconButton
          icon='close'
          label={`Close ${props.title}`}
          onClick={dismiss}
          disabled={props.busy}
        />
        <Show when={props.subtitle}>
          <p>{props.subtitle}</p>
        </Show>
      </header>
      {props.children}
    </dialog>
  );
}
