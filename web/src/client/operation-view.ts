import { AdminRequestError } from '../protocol/errors.ts';

export type OperationRead<T> = {
  data?: T;
  loading?: boolean;
  error?: string;
};

export function createOperationRead<T>(
  publish: (state: OperationRead<T>) => void,
  explain: (error: unknown) => string,
) {
  let request: AbortController | undefined;
  let load: ((signal: AbortSignal) => Promise<T>) | undefined;
  let data: T | undefined;
  let invalidated = false;

  function clear() {
    request?.abort();
    request = undefined;
    load = undefined;
    data = undefined;
    invalidated = false;
    publish({});
  }

  async function refresh() {
    if (!load) return;
    if (request) {
      invalidated = true;
      return;
    }
    const controller = new AbortController();
    request = controller;
    publish({ data, loading: true });
    try {
      const value = await load(controller.signal);
      if (!controller.signal.aborted) {
        data = value;
        publish({ data });
      }
    } catch (error) {
      if (!controller.signal.aborted) publish({ data, error: explain(error) });
    } finally {
      if (request === controller) {
        request = undefined;
        if (invalidated) {
          invalidated = false;
          void refresh();
        }
      }
    }
  }

  function select(next: (signal: AbortSignal) => Promise<T>) {
    clear();
    load = next;
    void refresh();
  }

  return { clear, refresh, select };
}

export type OperationField =
  & { name: string; label: string }
  & (
    | {
      type?: 'text' | 'password' | 'number' | 'textarea';
      required?: boolean;
      min?: number;
      max?: number;
    }
    | { type: 'checkbox'; checked?: boolean }
    | { type: 'select'; options: readonly { value: string; label: string }[] }
  );

export type OperationValues = Readonly<Record<string, string>>;
export type OperationDialog = {
  title: string;
  message?: string;
  confirm?: string;
  destructive?: boolean;
  fields?: readonly OperationField[];
};
type Operation = OperationDialog & {
  execute(values: OperationValues, signal: AbortSignal): Promise<unknown>;
  errors?: Readonly<Record<string, string>>;
};

export type OperationMutation = {
  dialog?: OperationDialog;
  busy?: boolean;
  error?: string;
};

export function createOperationMutation(
  publish: (state: OperationMutation) => void,
  explain: (error: unknown) => string,
  refresh: () => void,
) {
  let operation: Operation | undefined;
  let request: AbortController | undefined;

  function close() {
    if (request) return;
    operation = undefined;
    publish({});
  }

  function open(next: Operation) {
    if (request) return;
    operation = next;
    publish({ dialog: next });
  }

  function clear() {
    request?.abort();
    request = undefined;
    close();
  }

  async function submit(values: OperationValues) {
    if (!operation || request) return;
    const target = operation;
    const controller = new AbortController();
    request = controller;
    publish({ dialog: target, busy: true });
    try {
      await operation.execute(values, controller.signal);
      if (controller.signal.aborted) return;
      operation = undefined;
      publish({});
      refresh();
    } catch (error) {
      if (controller.signal.aborted) return;
      publish({
        dialog: target,
        error: error instanceof AdminRequestError
          ? target.errors?.[error.code] ?? explain(error)
          : error instanceof RangeError
          ? error.message
          : explain(error),
      });
    } finally {
      if (request === controller) request = undefined;
    }
  }

  return { clear, close, open, submit };
}
