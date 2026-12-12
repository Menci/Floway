import { describe, expect, test } from 'vitest';

import { decodeOpenAIError } from '../../src/common/error.ts';

describe('decodeOpenAIError', () => {
  test('extracts nested OpenAI error bodies and returns null otherwise', () => {
    const body = { error: { message: 'rate limit', type: 'rate_limit_error', code: 'rate_limit_exceeded' } };
    expect(decodeOpenAIError({ kind: 'json', value: body })).toEqual({ error: body });
    expect(decodeOpenAIError({ kind: 'json', value: { type: 'error', message: 'flat' } })).toBeNull();
    expect(decodeOpenAIError({ kind: 'text', text: 'bad gateway' })).toBeNull();
    expect(decodeOpenAIError({ kind: 'bytes', bytes: new Uint8Array([0xff, 0x00]) })).toBeNull();
    expect(decodeOpenAIError({ kind: 'none' })).toBeNull();
  });
});
