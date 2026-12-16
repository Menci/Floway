import { describe, expect, test } from 'vitest';

import {
  decodeOpenAIError,
  googleRpcHttpStatusCode,
  googleRpcStatusForHttpStatus,
} from '../../src/common/error.ts';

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

describe('googleRpcStatusForHttpStatus', () => {
  test('maps HTTP errors to Google RPC status names', () => {
    expect(googleRpcStatusForHttpStatus(400)).toBe('INVALID_ARGUMENT');
    expect(googleRpcStatusForHttpStatus(429)).toBe('RESOURCE_EXHAUSTED');
    expect(googleRpcStatusForHttpStatus(503)).toBe('UNAVAILABLE');
    expect(googleRpcStatusForHttpStatus(418)).toBeUndefined();
  });
});

describe('googleRpcHttpStatusCode', () => {
  test('keeps valid HTTP error status codes and falls back to 500 otherwise', () => {
    expect(googleRpcHttpStatusCode(429)).toBe(429);
    expect(googleRpcHttpStatusCode(8)).toBe(500);
  });
});
