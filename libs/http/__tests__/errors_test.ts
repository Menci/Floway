import { describe, expect, it } from 'vitest';

import {
  HTTP_TRANSPORT_FAILURE,
  HttpProtocolError,
  HttpTransportError,
  isFailoverTransportError,
} from '../src/errors.ts';

class TaggedTransportError extends Error {
  readonly [HTTP_TRANSPORT_FAILURE]: unknown;

  constructor(message: string, tag: unknown) {
    super(message);
    this[HTTP_TRANSPORT_FAILURE] = tag;
  }
}

describe('HttpTransportError and isFailoverTransportError', () => {
  it('uses a well-known global symbol and preserves cause and message on HttpTransportError', () => {
    expect(HTTP_TRANSPORT_FAILURE).toBe(Symbol.for('floway.http.transportFailure'));

    const cause = new TypeError('connection reset');
    const fromError = new HttpTransportError(cause);
    expect(fromError).toBeInstanceOf(Error);
    expect(fromError).toBeInstanceOf(HttpTransportError);
    expect(fromError.name).toBe('HttpTransportError');
    expect(fromError.message).toBe('connection reset');
    expect(fromError.cause).toBe(cause);
    expect(fromError[HTTP_TRANSPORT_FAILURE]).toBe(true);

    const fromPrimitive = new HttpTransportError('ECONNREFUSED');
    expect(fromPrimitive.message).toBe('ECONNREFUSED');
    expect(fromPrimitive.cause).toBe('ECONNREFUSED');

    const withExplicitMessage = new HttpTransportError(cause, 'upstream dial failed');
    expect(withExplicitMessage.message).toBe('upstream dial failed');
    expect(withExplicitMessage.cause).toBe(cause);
  });

  it('classifies tagged transport errors and homogeneous non-empty AggregateErrors as failover-eligible', () => {
    const httpErr = new HttpTransportError(new Error('socket hang up'));
    const customTagged = new TaggedTransportError('oauth refresh timed out', true);

    expect(isFailoverTransportError(httpErr)).toBe(true);
    expect(isFailoverTransportError(customTagged)).toBe(true);
    expect(isFailoverTransportError(new AggregateError([httpErr, customTagged]))).toBe(true);
    expect(isFailoverTransportError(new AggregateError([new AggregateError([httpErr]), customTagged]))).toBe(true);
  });

  it('excludes aborts, protocol errors, plain errors, untagged/falsy tags, non-Errors, and empty or mixed AggregateErrors', () => {
    const httpErr = new HttpTransportError(new Error('reset'));
    const nonEligible: unknown[] = [
      new DOMException('cancelled', 'AbortError'),
      new TypeError('cannot read properties of undefined'),
      new Error('generic internal error'),
      new HttpProtocolError('bad framing', 'BAD_HEADERS'),
      new TaggedTransportError('config failure', false),
      new TaggedTransportError('truthy non-boolean tag', 1),
      new AggregateError([]),
      new AggregateError([httpErr, new Error('repo failed')]),
      new AggregateError([httpErr, new TaggedTransportError('config', false)]),
      { [HTTP_TRANSPORT_FAILURE]: true, message: 'plain object' },
      null,
      undefined,
      'network error',
    ];

    for (const candidate of nonEligible) {
      expect(isFailoverTransportError(candidate)).toBe(false);
    }
  });
});
