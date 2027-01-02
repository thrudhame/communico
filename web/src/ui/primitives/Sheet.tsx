import type { JSX } from '@solidjs/web';
import { createEffect, createUniqueId, onCleanup, Show } from 'solid-js';
import { Button, IconButton } from './Button.tsx';

export function Sheet(props: {
  title: string;
  subtitle?: string;
  appearance?: 'detail' | 'plain';
  class?: string;
  busy?: boolean;
  leading?: JSX.Element;
  closeText?: JSX.Element;
  focusClose?: boolean;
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
        {props.leading}
        <h2 id={heading} tabindex={-1} autofocus={!props.focusClose}>
          {props.title}
        </h2>
        <Show
          when={props.closeText}
          fallback={
            <IconButton
              icon='close'
              label={`Close ${props.title}`}
              onClick={dismiss}
              disabled={props.busy}
            />
          }
        >
          <Button
            class='sheet__close'
            variant='outline'
            autofocus={props.focusClose}
            onClick={dismiss}
            disabled={props.busy}
          >
            {props.closeText}
          </Button>
        </Show>
        <Show when={props.subtitle}>
          <p>{props.subtitle}</p>
        </Show>
      </header>
      {props.children}
    </dialog>
  );
}
