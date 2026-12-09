import { describe, expect, test } from 'vitest';

import { decodeAnthropicError } from '../../src/anthropic-messages/index.ts';
import { decodeOpenAIError } from '../../src/common/index.ts';
import { decodeGeminiGenerateContentError } from '../../src/gemini-generate-content/index.ts';
import { decodeOpenAIResponsesError } from '../../src/openai-responses/index.ts';

describe('protocol error body decoders', () => {
  test('decodeOpenAIError extracts nested OpenAI error bodies and returns null otherwise', () => {
    const body = { error: { message: 'rate limit', type: 'rate_limit_error', code: 'rate_limit_exceeded' } };
    expect(decodeOpenAIError({ kind: 'json', value: body })).toEqual({ error: body });
    expect(decodeOpenAIError({ kind: 'json', value: { type: 'error', message: 'flat' } })).toBeNull();
    expect(decodeOpenAIError({ kind: 'text', text: 'bad gateway' })).toBeNull();
    expect(decodeOpenAIError({ kind: 'none' })).toBeNull();
  });

  test('decodeOpenAIResponsesError accepts both nested and flat OpenAI Responses error bodies', () => {
    const nested = { error: { message: 'bad input', type: 'invalid_request_error' } };
    const flat = { type: 'error', message: 'stream failed', code: 'server_error' };
    expect(decodeOpenAIResponsesError({ kind: 'json', value: nested })).toEqual({ error: nested });
    expect(decodeOpenAIResponsesError({ kind: 'json', value: flat })).toEqual({ error: flat });
    expect(decodeOpenAIResponsesError({ kind: 'json', value: { message: 'missing type' } })).toBeNull();
  });

  test('decodeAnthropicError extracts Anthropic error bodies and rejects non-Anthropic payloads', () => {
    const body = { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } };
    expect(decodeAnthropicError({ kind: 'json', value: body })).toEqual({ error: body });
    expect(decodeAnthropicError({ kind: 'json', value: { error: { message: 'openai shape' } } })).toBeNull();
  });

  test('decodeGeminiGenerateContentError unwraps single-element array errors and normalizes HTTP status', () => {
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
