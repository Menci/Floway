import { describe, expect, test } from 'vitest';

import { decodeOpenAIResponsesError } from '../../src/openai-responses/error.ts';

describe('decodeOpenAIResponsesError', () => {
  test('accepts both nested and flat OpenAI Responses error bodies', () => {
    const nested = { error: { message: 'bad input', type: 'invalid_request_error' } };
    const flat = { type: 'error', message: 'stream failed', code: 'server_error' };
    expect(decodeOpenAIResponsesError({ kind: 'json', value: nested })).toEqual({ error: nested });
    expect(decodeOpenAIResponsesError({ kind: 'json', value: flat })).toEqual({ error: flat });
    expect(decodeOpenAIResponsesError({ kind: 'json', value: { message: 'missing type' } })).toBeNull();
    expect(decodeOpenAIResponsesError({ kind: 'bytes', bytes: new Uint8Array([0xff, 0x00]) })).toBeNull();
    expect(decodeOpenAIResponsesError({ kind: 'none' })).toBeNull();
  });
});
