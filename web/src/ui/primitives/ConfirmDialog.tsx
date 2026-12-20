import type { JSX } from '@solidjs/web';
import { Button } from './Button.tsx';
import { Sheet } from './Sheet.tsx';

export function ConfirmDialog(props: {
  title: string;
  confirmLabel: string;
  busy?: boolean;
  onCancel(): void;
  onConfirm(): void;
  children: JSX.Element;
}) {
  return (
    <Sheet title={props.title} busy={props.busy} onDismiss={props.onCancel}>
      <div class='confirm-dialog__body'>{props.children}</div>
      <footer class='confirm-dialog__actions'>
        <Button disabled={props.busy} onClick={props.onCancel}>Cancel</Button>
        <Button
          variant='danger'
          disabled={props.busy}
          onClick={props.onConfirm}
        >
          {props.confirmLabel}
        </Button>
      </footer>
    </Sheet>
  );
}
