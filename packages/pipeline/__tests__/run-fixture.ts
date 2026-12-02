import { createHostScope } from '../src/index.ts';
import type { RootHostScope } from '../src/index.ts';

export interface TestHost<S> {
  readonly host: RootHostScope;
  readonly services: S;
  readonly controller: AbortController;
  readonly background: Promise<unknown>[];
  readonly errors: unknown[];
  readonly settle: () => Promise<void>;
  readonly abort: (reason?: unknown) => void;
}

export const hostFor = <S>(services: S): TestHost<S> => {
  const controller = new AbortController();
  const background: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const host = createHostScope({
    signal: controller.signal,
    waitUntil: work => {
      background.push(work.catch(error => {
        errors.push(error);
      }));
    },
  });
  return {
    host,
    services,
    controller,
    background,
    errors,
    settle: async () => {
      while (true) {
        const snapshot = [...background];
        await Promise.all(snapshot);
        if (background.length === snapshot.length) break;
      }
    },
    abort: reason => { controller.abort(reason); },
  };
};

export const flushMacrotask = (): Promise<void> => new Promise(resolve => {
  setTimeout(resolve, 0);
});
