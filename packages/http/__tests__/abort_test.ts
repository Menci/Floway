import { describe, expect, it } from 'vitest';

import { signalAbortReason } from '../src/abort.ts';

describe('signalAbortReason', () => {
  it('returns an Error reason as-is', () => {
    const controller = new AbortController();
    const cause = new RangeError('custom abort');
    controller.abort(cause);
    expect(signalAbortReason(controller.signal)).toBe(cause);
  });

  it('wraps string and undefined reasons in a DOMException AbortError', () => {
    const withString = new AbortController();
    withString.abort('cancelled by caller');
    const stringErr = signalAbortReason(withString.signal);
    expect(stringErr).toBeInstanceOf(DOMException);
    expect(stringErr.name).toBe('AbortError');
    expect(stringErr.message).toBe('cancelled by caller');

    const withNull = new AbortController();
    withNull.abort(null);
    const nullErr = signalAbortReason(withNull.signal);
    expect(nullErr).toBeInstanceOf(DOMException);
    expect(nullErr.name).toBe('AbortError');
    expect(nullErr.message).toBe('aborted');
  });

  it('safely formats Object.create(null) and uncoercible abort reasons without throwing TypeError', () => {
    const withNullProto = new AbortController();
    withNullProto.abort(Object.create(null));
    const nullProtoErr = signalAbortReason(withNullProto.signal);
    expect(nullProtoErr).toBeInstanceOf(DOMException);
    expect(nullProtoErr.name).toBe('AbortError');
    expect(nullProtoErr.message).toBe('[object Object]');

    const withHostile = new AbortController();
    withHostile.abort({
      [Symbol.toPrimitive]() {
        throw new Error('cannot coerce');
      },
    });
    const hostileErr = signalAbortReason(withHostile.signal);
    expect(hostileErr).toBeInstanceOf(DOMException);
    expect(hostileErr.name).toBe('AbortError');
    expect(hostileErr.message).toBe('[object Object]');
  });
});
