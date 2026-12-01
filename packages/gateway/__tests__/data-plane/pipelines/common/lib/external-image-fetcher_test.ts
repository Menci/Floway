import { expect, test, vi } from 'vitest';

import { createExternalImageFetcher } from '../../../../../src/data-plane/pipelines/common/lib/external-image-fetcher.ts';
import { initExternalResourceFetcher } from '@floway-dev/platform';

test('external-image-fetcher classifies timeout strictly via isCausedBy rather than timeoutSignal.aborted', async () => {
  // 1. Rejection caused by timeoutSignal.reason -> 'timeout'
  const timeout1 = new AbortController();
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout1.signal);
  try {
    initExternalResourceFetcher((_url, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(new Error('wrapped fetch abort', { cause: signal.reason }));
      }, { once: true });
    }));
    const fetcher1 = createExternalImageFetcher();
    const pending1 = fetcher1('https://images.example/timeout.png');
    timeout1.abort(new DOMException('timed out', 'TimeoutError'));
    expect(await pending1).toEqual({ type: 'timeout' });

    // 2. Unrelated transport error rejected even after timeoutSignal has already aborted -> 'transport-error'
    const timeout2 = new AbortController();
    timeoutSpy.mockReturnValueOnce(timeout2.signal);
    const transportError = new Error('ECONNRESET');
    initExternalResourceFetcher((_url, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(transportError);
      }, { once: true });
    }));
    const fetcher2 = createExternalImageFetcher();
    const pending2 = fetcher2('https://images.example/reset.png');
    timeout2.abort(new DOMException('timed out', 'TimeoutError'));
    expect(await pending2).toEqual({ type: 'transport-error', error: transportError });
  } finally {
    timeoutSpy.mockRestore();
  }
});

test('external-image-fetcher returns ordinary aborted result without throwing and never poisons cache for subsequent attempts', async () => {
  const bytes = new Uint8Array([137, 80, 78, 71]);
  let calls = 0;
  initExternalResourceFetcher((_url, signal) => {
    calls += 1;
    if (calls === 1) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return Promise.resolve(new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } }));
  });

  const fetcher = createExternalImageFetcher();

  // Pre-aborted signal returns ordinary aborted result without invoking transport or caching.
  const preAborted = new AbortController();
  const preReason = new Error('already canceled');
  preAborted.abort(preReason);
  expect(await fetcher('https://images.example/retry.png', preAborted.signal)).toEqual({
    type: 'aborted',
    reason: preReason,
  });
  expect(calls).toBe(0);

  // Attempt 1 aborts mid-flight while Attempt 2 (concurrent failover/retry) shares the URL.
  const attempt1 = new AbortController();
  const attempt1Reason = new Error('attempt 1 discarded');
  const attempt2 = new AbortController();
  const p1 = fetcher('https://images.example/retry.png', attempt1.signal);
  const p2 = fetcher('https://images.example/retry.png', attempt2.signal);
  attempt1.abort(attempt1Reason);

  expect(await p1).toEqual({ type: 'aborted', reason: attempt1Reason });
  expect(await p2).toEqual({
    type: 'success',
    finalUrl: new URL('https://images.example/retry.png'),
    status: 200,
    mediaType: 'image/png',
    data: bytes,
  });
  expect(calls).toBe(2);

  // Subsequent fetch hits the cached successful result without another network call.
  expect(await fetcher('https://images.example/retry.png')).toMatchObject({ type: 'success', status: 200 });
  expect(calls).toBe(2);
});
