import { describe, expect, it } from 'vitest';

import { toRequestInit } from '../src/request-body.ts';

describe('toRequestInit', () => {
  it('omits signal when passed as undefined while preserving other fields', () => {
    const body = new Uint8Array([1, 2, 3]);
    const result = toRequestInit({
      method: 'POST',
      headers: [['content-type', 'application/octet-stream']],
      body,
      signal: undefined,
    });

    expect('signal' in result).toBe(false);
    expect(result.method).toBe('POST');
    expect(result.headers).toEqual([['content-type', 'application/octet-stream']]);
    expect(result.body).toBe(body);
  });

  it('preserves an explicit AbortSignal or null signal and null body', () => {
    const controller = new AbortController();
    const withSignal = toRequestInit({
      method: 'GET',
      body: null,
      signal: controller.signal,
    });
    expect(withSignal.signal).toBe(controller.signal);
    expect(withSignal.body).toBeNull();

    const withNullSignal = toRequestInit({
      method: 'GET',
      signal: null,
    });
    expect(withNullSignal.signal).toBeNull();
    expect('body' in withNullSignal).toBe(false);
  });
});
