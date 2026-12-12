import { describe, expect, test } from 'vitest';

import { decodeAnthropicError } from '../../src/anthropic-messages/error.ts';

describe('decodeAnthropicError', () => {
  test('extracts Anthropic error bodies and rejects non-Anthropic payloads', () => {
    const body = { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } };
    expect(decodeAnthropicError({ kind: 'json', value: body })).toEqual({ error: body });
    expect(decodeAnthropicError({ kind: 'json', value: { error: { message: 'openai shape' } } })).toBeNull();
    expect(decodeAnthropicError({ kind: 'text', text: 'bad gateway' })).toBeNull();
    expect(decodeAnthropicError({ kind: 'bytes', bytes: new Uint8Array([0xff, 0x00]) })).toBeNull();
    expect(decodeAnthropicError({ kind: 'none' })).toBeNull();
  });
});
