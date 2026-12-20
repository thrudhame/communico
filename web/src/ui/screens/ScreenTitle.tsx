import type { JSX } from '@solidjs/web';
import { Show } from 'solid-js';

export function ScreenTitle(props: {
  title: string;
  subtitle?: string;
  aside?: JSX.Element;
  controls?: JSX.Element;
}) {
  return (
    <header class='screen-title'>
      <h1>{props.title}</h1>
      {props.aside}
      <Show when={props.subtitle}>
        <p>{props.subtitle}</p>
      </Show>
      {props.controls}
    </header>
  );
}
