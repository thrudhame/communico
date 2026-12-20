import type { JSX } from '@solidjs/web';

export function Pill(
  props: { tone?: 'info' | 'warning' | 'neutral'; children: JSX.Element },
) {
  return (
    <span class={['pill', `pill--${props.tone ?? 'neutral'}`]}>
      {props.children}
    </span>
  );
}
