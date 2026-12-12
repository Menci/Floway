import { afterEach, describe, expect, it, vi } from 'vitest';

import { createStreamKeepAliveWaiter } from '../../../../../src/data-plane/pipelines/common/lib/keepalive.ts';
import { ok, type Result } from '@floway-dev/pipeline';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('createStreamKeepAliveWaiter', () => {
  it('reuses one rolling timer across rapid steps, emits keepalive after idle interval, and delivers steps resolving between waits', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const waiter = createStreamKeepAliveWaiter<string, never>(controller.signal, 100);

    try {
      // Rapid step resolves at t=40ms before first keepalive (t=100ms).
      const step1 = deferred<IteratorResult<Result<string, never>>>();
      const wait1 = waiter.wait(step1.promise);
      await vi.advanceTimersByTimeAsync(40);
      step1.resolve({ done: false, value: ok('a') });
      expect(await wait1).toEqual({ kind: 'step', step: { done: false, value: ok('a') } });

      // Next pending step stalls: timer fires at t=100ms (remaining 40ms -> reschedules to t=140ms).
      const step2 = deferred<IteratorResult<Result<string, never>>>();
      const wait2 = waiter.wait(step2.promise);
      await vi.advanceTimersByTimeAsync(99);
      let settled = false;
      void wait2.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(await wait2).toEqual({ kind: 'keepalive' });

      // step2 resolves while caller is processing the keepalive (between wait() calls).
      step2.resolve({ done: false, value: ok('b') });
      await Promise.resolve();

      // Passing the same pending promise immediately delivers the buffered step.
      expect(await waiter.wait(step2.promise)).toEqual({
        kind: 'step',
        step: { done: false, value: ok('b') },
      });
    } finally {
      waiter.dispose();
    }
  });

  it('wakes immediately with aborted on signal abort and propagates pending rejections', async () => {
    const controller = new AbortController();
    const waiter = createStreamKeepAliveWaiter<string, never>(controller.signal, 10_000);
    try {
      const pending = deferred<IteratorResult<Result<string, never>>>();
      const waitAbort = waiter.wait(pending.promise);
      controller.abort('client gone');
      expect(await waitAbort).toEqual({ kind: 'aborted' });
      expect(await waiter.wait(pending.promise)).toEqual({ kind: 'aborted' });
    } finally {
      waiter.dispose();
    }

    const controller2 = new AbortController();
    const waiter2 = createStreamKeepAliveWaiter<string, never>(controller2.signal, 10_000);
    try {
      const failing = deferred<IteratorResult<Result<string, never>>>();
      const waitErr = waiter2.wait(failing.promise);
      failing.reject(new Error('stream boom'));
      await expect(waitErr).rejects.toThrow('stream boom');
    } finally {
      waiter2.dispose();
    }
  });
});
