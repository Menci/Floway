import { describe, expect, test } from 'vitest';

import {
  decodeGeminiGenerateContentError,
  googleRpcHttpStatusCode,
} from '../../src/gemini-generate-content/error.ts';

describe('decodeGeminiGenerateContentError', () => {
  test('unwraps single-element array errors without overwriting HTTP status', () => {
    const inner = { error: { code: 429, message: 'quota exceeded', status: 'RESOURCE_EXHAUSTED' } };
    expect(decodeGeminiGenerateContentError({ kind: 'json', value: [inner] })).toEqual({
      error: inner,
    });

    const nonHttpCode = { error: { code: 8, message: 'rpc resource exhausted', status: 'RESOURCE_EXHAUSTED' } };
    expect(decodeGeminiGenerateContentError({ kind: 'json', value: nonHttpCode })).toEqual({
      error: nonHttpCode,
    });

    expect(decodeGeminiGenerateContentError({ kind: 'text', text: 'html' })).toBeNull();
    expect(decodeGeminiGenerateContentError({ kind: 'bytes', bytes: new Uint8Array([0xff, 0x00]) })).toBeNull();
    expect(decodeGeminiGenerateContentError({ kind: 'none' })).toBeNull();
  });
});

describe('googleRpcHttpStatusCode', () => {
  test('keeps valid HTTP error status codes and falls back to 500 otherwise', () => {
    expect(googleRpcHttpStatusCode(429)).toBe(429);
    expect(googleRpcHttpStatusCode(8)).toBe(500);
  });
});
