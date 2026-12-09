import { describe, expect, test } from 'vitest';

import { decodeGeminiGenerateContentError } from '../../src/gemini-generate-content/error.ts';

describe('decodeGeminiGenerateContentError', () => {
  test('unwraps single-element array errors and normalizes HTTP status', () => {
    const inner = { error: { code: 429, message: 'quota exceeded', status: 'RESOURCE_EXHAUSTED' } };
    expect(decodeGeminiGenerateContentError({ kind: 'json', value: [inner] })).toEqual({
      error: inner,
      httpStatus: 429,
    });

    const nonHttpCode = { error: { code: 8, message: 'rpc resource exhausted', status: 'RESOURCE_EXHAUSTED' } };
    expect(decodeGeminiGenerateContentError({ kind: 'json', value: nonHttpCode })).toEqual({
      error: nonHttpCode,
      httpStatus: 500,
    });

    expect(decodeGeminiGenerateContentError({ kind: 'text', text: 'html' })).toBeNull();
  });
});
