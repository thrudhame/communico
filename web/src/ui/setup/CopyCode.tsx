import { createSignal, createUniqueId } from 'solid-js';
import { Button } from '../primitives/Button.tsx';

export function CopyCode(
  props: { label: string; value: string; rows: number },
) {
  const id = createUniqueId();
  const [status, setStatus] = createSignal('Copy code');
  let field!: HTMLTextAreaElement;

  async function copy() {
    try {
      await navigator.clipboard.writeText(props.value);
      setStatus('Copied');
    } catch {
      // Setup can run on ordinary HTTP, where Clipboard API is unavailable.
      field.focus();
      field.select();
      setStatus(
        document.execCommand('copy') ? 'Copied' : 'Selected - copy manually',
      );
    }
  }

  return (
    <div class='setup-field'>
      <div class='setup-row'>
        <label for={id}>{props.label}</label>
        <Button class='setup-copy' variant='outline' onClick={copy}>
          <span aria-live='polite'>{status()}</span>
        </Button>
      </div>
      <textarea
        id={id}
        ref={field}
        rows={props.rows}
        value={props.value}
        readonly
        spellcheck={false}
      />
    </div>
  );
}
