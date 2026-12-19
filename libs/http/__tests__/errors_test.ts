import { describe, expect, it } from 'vitest';

import {
  findHttpBodySourceError,
  HTTP_TRANSPORT_FAILURE,
  HttpBodySourceError,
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

describe('HttpBodySourceError and findHttpBodySourceError', () => {
  it('preserves cause on HttpBodySourceError and is never failover-eligible', () => {
    const rootCause = new Error('ENOENT: missing blob');
    const bodyErr = new HttpBodySourceError('blob missing', { cause: rootCause });
    expect(bodyErr).toBeInstanceOf(Error);
    expect(bodyErr).toBeInstanceOf(HttpBodySourceError);
    expect(bodyErr.name).toBe('HttpBodySourceError');
    expect(bodyErr.message).toBe('blob missing');
    expect(bodyErr.cause).toBe(rootCause);

    expect(isFailoverTransportError(bodyErr)).toBe(false);
    expect(isFailoverTransportError(new HttpTransportError(bodyErr))).toBe(false);
    expect(isFailoverTransportError(new AggregateError([new HttpTransportError(bodyErr)]))).toBe(false);
  });

  it('recursively unwraps direct, nested cause (Undici fetch failed), and AggregateError chains while guarding cycles', () => {
    const bodyErr = new HttpBodySourceError('corrupt sha256');
    const undiciWrapped = new TypeError('fetch failed', { cause: bodyErr });
    const deeplyWrapped = new Error('outer', { cause: new TypeError('mid', { cause: undiciWrapped }) });
    const aggregated = new AggregateError([
      new HttpTransportError(new Error('proxy 1 refused')),
      new TypeError('fetch failed', { cause: bodyErr }),
    ]);

    expect(findHttpBodySourceError(bodyErr)).toBe(bodyErr);
    expect(findHttpBodySourceError(undiciWrapped)).toBe(bodyErr);
    expect(findHttpBodySourceError(deeplyWrapped)).toBe(bodyErr);
    expect(findHttpBodySourceError(aggregated)).toBe(bodyErr);

    // Cycles in `cause` and `AggregateError.errors` terminate cleanly without infinite recursion.
    const cyclicCause: Error & { cause?: unknown } = new Error('cyclic');
    cyclicCause.cause = cyclicCause;
    expect(findHttpBodySourceError(cyclicCause)).toBeNull();

    const cyclicAgg = new AggregateError([], 'cyclic-agg');
    (cyclicAgg.errors as unknown[]).push(cyclicAgg);
    expect(findHttpBodySourceError(cyclicAgg)).toBeNull();

    const cyclicBeforeMatch = new AggregateError([cyclicCause, cyclicAgg, undiciWrapped]);
    expect(findHttpBodySourceError(cyclicBeforeMatch)).toBe(bodyErr);

    for (const nonMatch of [
      null,
      new Error('plain'),
      new HttpTransportError(new Error('reset')),
      { [Symbol.for('floway.http.bodySourceError')]: true, message: 'plain object' },
    ]) {
      expect(findHttpBodySourceError(nonMatch)).toBeNull();
    }
  });
});
