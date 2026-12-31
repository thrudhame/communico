import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  type B2PickerState,
  type B2Selection,
  createB2Picker,
  type DiscoverB2,
} from '../../client/b2.ts';
import { Button } from '../primitives/Button.tsx';

export function B2Fields(props: {
  discover: DiscoverB2;
  onSelection(selection?: B2Selection): void;
  busy: boolean;
  fieldClass: string;
  scope?: string;
}) {
  let id!: HTMLInputElement;
  let key!: HTMLInputElement;
  const [state, setState] = createSignal<B2PickerState>({});
  const picker = createB2Picker(props.discover, (next, selection) => {
    setState(next);
    props.onSelection(
      selection && function submit(fields) {
        const target = selection(fields);
        id.value = '';
        key.value = '';
        picker.reset();
        return target;
      },
    );
  });
  onCleanup(picker.reset);
  createEffect(() => props.scope, () => picker.reset());
  function find() {
    void picker.find({ applicationKeyId: id.value, applicationKey: key.value });
  }
  return (
    <>
      <label class={props.fieldClass}>
        Application key ID
        <input
          ref={id}
          class='operation-input'
          name='applicationKeyId'
          required
          autocomplete='off'
          disabled={props.busy}
          onInput={picker.reset}
        />
      </label>
      <label class={props.fieldClass}>
        Application key
        <input
          ref={key}
          class='operation-input'
          name='applicationKey'
          type='password'
          required
          autocomplete='new-password'
          disabled={props.busy}
          onInput={picker.reset}
        />
      </label>
      <div class='backup-form-grid__wide'>
        <Button
          variant='outline'
          disabled={props.busy || state().pending}
          onClick={find}
        >
          {state().pending ? 'Finding buckets...' : 'Find buckets'}
        </Button>
        <Show when={state().error}>
          <p role='alert' class='operation-error'>{state().error}</p>
        </Show>
      </div>
      <Show when={state().discovery}>
        {(result) => (
          <>
            <label class={props.fieldClass}>
              Bucket ({result().region})
              <select
                class='operation-input'
                name='bucket'
                required
                disabled={props.busy}
              >
                <option value=''>Choose a bucket</option>
                <For each={result().buckets}>
                  {(bucket) => <option value={bucket}>{bucket}</option>}
                </For>
              </select>
            </label>
            <label class={props.fieldClass}>
              {result().namePrefix
                ? `Folder starting with ${result().namePrefix}`
                : 'Folder (optional)'}
              <input
                class='operation-input'
                name='prefix'
                value={result().namePrefix}
                required={!!result().namePrefix}
                disabled={props.busy}
              />
            </label>
          </>
        )}
      </Show>
    </>
  );
}
