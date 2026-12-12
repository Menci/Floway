import { describe, expect, it, vi } from 'vitest';

import { isReplayableBody, readReplayableBody, toRequestInit } from '../src/request-body.ts';
import type { ReplayableBody } from '../src/types.ts';

const makeReplayable = (chunks: readonly Uint8Array[], contentLength?: number): ReplayableBody => ({
  contentLength: contentLength ?? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
  open: () => new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }),
});

describe('isReplayableBody', () => {
  it('distinguishes ReplayableBody from primitives and standard BodyInit values', () => {
    expect(isReplayableBody(makeReplayable([new Uint8Array([1, 2])]))).toBe(true);
    expect(isReplayableBody(null)).toBe(false);
    expect(isReplayableBody(undefined)).toBe(false);
    expect(isReplayableBody('text')).toBe(false);
    expect(isReplayableBody(new Uint8Array([1, 2]))).toBe(false);
    expect(isReplayableBody(new Blob(['abc']))).toBe(false);
    expect(isReplayableBody(new ReadableStream())).toBe(false);
    expect(isReplayableBody({ contentLength: 2 })).toBe(false);
    expect(isReplayableBody({ open: () => new ReadableStream() })).toBe(false);
  });
});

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

  it('supports lowering a ReplayableBody via an explicit native body override and rejects unlowered single-arg calls', () => {
    const replayable = makeReplayable([new Uint8Array([1, 2, 3])]);
    expect(() => toRequestInit({ method: 'POST', body: replayable })).toThrow(TypeError);

    const stream = replayable.open();
    const lowered = toRequestInit({ method: 'POST', body: replayable, signal: undefined }, stream);
    expect(lowered.body).toBe(stream);
    expect('signal' in lowered).toBe(false);

    const stripped = toRequestInit({ method: 'POST', body: replayable }, undefined);
    expect('body' in stripped).toBe(false);
  });
});

describe('readReplayableBody', () => {
  it('reads multi-chunk and zero-length replayable bodies into exact Uint8Array buffers', async () => {
    const replayable = makeReplayable([
      new TextEncoder().encode('hello '),
      new TextEncoder().encode('world'),
    ]);
    const first = await readReplayableBody(replayable);
    const second = await readReplayableBody(replayable);

    expect(first).toBeInstanceOf(Uint8Array);
    expect(first.buffer).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(first)).toBe('hello world');
    expect(second).toEqual(first);

    const empty = await readReplayableBody(makeReplayable([]));
    expect(empty.byteLength).toBe(0);
    expect(empty.buffer).toBeInstanceOf(ArrayBuffer);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid contentLength %s without opening the stream', async contentLength => {
    const open = vi.fn(() => new ReadableStream<Uint8Array>());
    await expect(readReplayableBody({ contentLength, open })).rejects.toThrow(RangeError);
    expect(open).not.toHaveBeenCalled();
  });

  it('cancels the reader and throws RangeError when the stream exceeds declared contentLength', async () => {
    const cancel = vi.fn();
    const body: ReplayableBody = {
      contentLength: 2,
      open: () => new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel,
      }),
    };

    await expect(readReplayableBody(body)).rejects.toThrow(RangeError);
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel.mock.calls[0]?.[0]).toBeInstanceOf(RangeError);
  });

  it('throws RangeError when the stream ends before declared contentLength', async () => {
    const body = makeReplayable([new Uint8Array([1, 2])], 4);
    await expect(readReplayableBody(body)).rejects.toThrow(RangeError);
  });

  it('cancels the reader and throws TypeError on non-Uint8Array chunks', async () => {
    const cancel = vi.fn();
    const body: ReplayableBody = {
      contentLength: 3,
      open: () => new ReadableStream({
        start(controller) {
          controller.enqueue('abc' as unknown as Uint8Array);
        },
        cancel,
      }),
    };

    await expect(readReplayableBody(body)).rejects.toThrow(TypeError);
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel.mock.calls[0]?.[0]).toBeInstanceOf(TypeError);
  });

  it('propagates the original read failure even if reader cancellation throws', async () => {
    const failure = new Error('source failed');
    const cancel = vi.fn(() => {
      throw new Error('cancel failed');
    });
    const body: ReplayableBody = {
      contentLength: 2,
      open: () => new ReadableStream<Uint8Array>({
        pull() {
          throw failure;
        },
        cancel,
      }),
    };

    await expect(readReplayableBody(body)).rejects.toBe(failure);
  });
});
