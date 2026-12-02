import { expect } from 'vitest';

export interface StrictWaitUntil {
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly errors: unknown[];
  readonly drain: () => Promise<void>;
  readonly drainAndExpectNoErrors: () => Promise<void>;
  readonly takeErrors: () => Promise<unknown[]>;
}

export const createStrictWaitUntil = (): StrictWaitUntil => {
  const pending: Promise<unknown>[] = [];
  const errors: unknown[] = [];

  const waitUntil = (work: Promise<unknown>): void => {
    const tracked = work.then(
      () => undefined,
      error => {
        errors.push(error);
      },
    );
    pending.push(tracked);
  };

  const drain = async (): Promise<void> => {
    while (pending.length > 0) {
      const batch = pending.splice(0);
      await Promise.all(batch);
    }
  };

  const drainAndExpectNoErrors = async (): Promise<void> => {
    await drain();
    expect(errors).toEqual([]);
  };

  const takeErrors = async (): Promise<unknown[]> => {
    await drain();
    return errors.splice(0);
  };

  return { waitUntil, errors, drain, drainAndExpectNoErrors, takeErrors };
};
