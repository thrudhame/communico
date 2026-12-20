import type { JSX } from '@solidjs/web';
import { For } from 'solid-js';

export function DataTable(props: {
  label: string;
  columns: readonly string[];
  children: JSX.Element;
}) {
  return (
    <div class='data-table'>
      <table aria-label={props.label}>
        <thead>
          <tr>
            <For each={props.columns}>
              {(column) => <th scope='col'>{column}</th>}
            </For>
          </tr>
        </thead>
        <tbody>{props.children}</tbody>
      </table>
    </div>
  );
}
