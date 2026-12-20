import { Show } from 'solid-js';
import { routeHref } from '../../platform/router.ts';
import { ScreenTitle } from './ScreenTitle.tsx';

export function RouteStub(props: { title: string; section?: string }) {
  return (
    <div class='screen route-stub'>
      <ScreenTitle title={props.title} />
      <p>
        <Show
          when={props.section === 'media'}
          fallback={<>This screen is not available in this build.</>}
        >
          Media settings are not available in this build.
        </Show>
      </p>
      <a href={routeHref('overview')}>Back to Overview</a>
    </div>
  );
}
