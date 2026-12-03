import { describe, expect, test } from 'vitest';

import { safeErrorMessage, toInternalDebugError } from '../src/error.ts';

describe('error formatting and cause serialization', () => {
  test('toInternalDebugError terminates cleanly on self-cyclic and mutual error.cause cycles', () => {
    const selfCyclic = new Error('self-loop');
    selfCyclic.cause = selfCyclic;

    const serializedSelf = toInternalDebugError(selfCyclic);
    expect(serializedSelf.message).toBe('self-loop');
    expect(serializedSelf.cause).toBe('[Circular]');

    const errA = new Error('cycle-a');
    const errB = new Error('cycle-b', { cause: errA });
    errA.cause = errB;

    const serializedMutual = toInternalDebugError(errA);
    expect(serializedMutual.message).toBe('cycle-a');
    expect(serializedMutual.cause).toMatchObject({
      name: 'Error',
      message: 'cycle-b',
      cause: '[Circular]',
    });
  });

  test('safeErrorMessage and toInternalDebugError handle null-prototype and throwing coercions', () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.detail = 'opaque';

    const throwingToString = {
      toString() {
        throw new Error('toString exploded');
      },
    };
    const throwingPrimitive = {
      [Symbol.toPrimitive]() {
        throw new Error('toPrimitive exploded');
      },
    };
    const totallyUnprintable = {
      toString() {
        throw new Error('toString exploded');
      },
      get [Symbol.toStringTag]() {
        throw new Error('toStringTag exploded');
      },
    };

    expect(safeErrorMessage(nullProto)).toBe('[object Object]');
    expect(safeErrorMessage(throwingToString)).toBe('[object Object]');
    expect(safeErrorMessage(throwingPrimitive)).toBe('[object Object]');
    expect(safeErrorMessage(totallyUnprintable)).toBe('[unprintable]');

    expect(toInternalDebugError(nullProto)).toMatchObject({
      type: 'internal_error',
      message: '[object Object]',
    });
    expect(toInternalDebugError(throwingPrimitive)).toMatchObject({
      type: 'internal_error',
      message: '[object Object]',
    });
    expect(toInternalDebugError(totallyUnprintable)).toMatchObject({
      type: 'internal_error',
      message: '[unprintable]',
    });
  });
});
