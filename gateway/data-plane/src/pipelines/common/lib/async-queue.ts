export const createAsyncMessageQueue = <T>() => {
  const buffered: T[] = [];
  let closed = false;
  let failed = false;
  let failureError: unknown;
  let waiter: {
    readonly resolve: (result: IteratorResult<T, undefined>) => void;
    readonly reject: (error: unknown) => void;
  } | null = null;

  return {
    push: (value: T): boolean => {
      if (closed || failed) return false;
      if (waiter !== null) {
        const next = waiter;
        waiter = null;
        next.resolve({ done: false, value });
        return true;
      }
      buffered.push(value);
      return true;
    },
    close: (): void => {
      if (closed) return;
      closed = true;
      if (waiter !== null && buffered.length === 0) {
        const next = waiter;
        waiter = null;
        next.resolve({ done: true, value: undefined });
      }
    },
    abort: (): void => {
      buffered.length = 0;
      closed = true;
      if (waiter !== null) {
        const next = waiter;
        waiter = null;
        next.resolve({ done: true, value: undefined });
      }
    },
    fail: (error: unknown): void => {
      if (failed) return;
      failed = true;
      failureError = error;
      closed = true;
      buffered.length = 0;
      if (waiter !== null) {
        const next = waiter;
        waiter = null;
        next.reject(error);
      }
    },
    shift: (): Promise<IteratorResult<T, undefined>> => {
      if (buffered.length > 0) {
        return Promise.resolve({ done: false, value: buffered.shift()! });
      }
      if (failed) {
        return Promise.reject(failureError);
      }
      if (closed) {
        return Promise.resolve({ done: true, value: undefined });
      }
      return new Promise<IteratorResult<T, undefined>>((resolve, reject) => {
        waiter = { resolve, reject };
      });
    },
  };
};
