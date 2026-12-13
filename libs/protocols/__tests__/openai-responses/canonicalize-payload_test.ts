import { expect, test } from 'vitest';

import { createLazyText, isLazyText } from '@floway-dev/protocols/common';
import { canonicalizeOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { assertEquals } from '@floway-dev/test-utils';

test('canonicalizes string and implicit-message wire inputs', () => {
  const simple = canonicalizeOpenAIResponsesPayload({ model: 'gpt-test', input: 'hello' });
  assertEquals(simple, {
    model: 'gpt-test',
    payload: {
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    },
  });
  expect('payload' in simple && 'model' in simple.payload).toBe(false);

  assertEquals(canonicalizeOpenAIResponsesPayload({
    model: 'gpt-test',
    input: [
      { role: 'system', content: 'rules', phase: 'future_phase' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'look', prompt_cache_breakpoint: { mode: 'future_mode' } },
          { type: 'input_image', file_id: 'file_1', detail: 'original', prompt_cache_breakpoint: { mode: 'explicit' } },
          { type: 'input_file', file_id: 'file_2', prompt_cache_breakpoint: { mode: 'explicit' } },
        ],
      },
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'function_call_output', call_id: 'call_1', output: 'result' },
    ],
  }), {
    model: 'gpt-test',
    payload: {
      input: [
        { type: 'message', role: 'system', content: 'rules', phase: 'future_phase' },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'look', prompt_cache_breakpoint: { mode: 'future_mode' } },
            { type: 'input_image', file_id: 'file_1', detail: 'original', prompt_cache_breakpoint: { mode: 'explicit' } },
            { type: 'input_file', file_id: 'file_2', prompt_cache_breakpoint: { mode: 'explicit' } },
          ],
        },
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'function_call_output', call_id: 'call_1', output: 'result' },
      ],
    },
  });
});

test('rejects a payload without a usable model at the canonical boundary', () => {
  for (const payload of [
    { input: 'hello' },
    { model: '', input: 'hello' },
    { model: 42, input: 'hello' },
    { model: null, input: 'hello' },
  ]) {
    assertEquals(canonicalizeOpenAIResponsesPayload(payload), {
      error: {
        message: expect.any(String), param: 'model', code: 'missing_required_parameter',
      },
    });
  }
});

test('rejects a separate namespace on callable tool selectors', () => {
  for (const tool_choice of [
    { type: 'function', namespace: 'files', name: 'read' },
    { type: 'allowed_tools', mode: 'required', tools: [{ type: 'custom', namespace: 'files', name: 'edit' }] },
  ]) {
    expect(canonicalizeOpenAIResponsesPayload({ model: 'm', input: 'hi', tool_choice })).toEqual({
      error: {
        message: expect.any(String),
        param: 'tool_choice',
      },
    });
  }
});

test('rejects output-only results on an input web_search_call', () => {
  expect(canonicalizeOpenAIResponsesPayload({
    model: 'm',
    input: [{ type: 'web_search_call', id: 'ws_1', status: 'completed', results: [] }],
  })).toEqual({
    error: {
      message: expect.any(String),
      param: 'input[0].results',
    },
  });
});

test('rejects malformed untyped input items at the canonical boundary', () => {
  for (const malformed of [
    null,
    42,
    { content: 'missing role' },
    { role: 'unknown', content: 'invalid role' },
    { role: 'user', content: [null] },
    { role: 'user', content: [{}] },
    { role: 'user', content: [{ type: 'input_text' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'invalid breakpoint', prompt_cache_breakpoint: {} }] },
    { role: 'user', content: 'invalid phase', phase: 42 },
  ]) {
    assertEquals(canonicalizeOpenAIResponsesPayload({ model: 'gpt-test', input: [malformed] }), {
      error: {
        message: expect.any(String), param: 'input[0]',
      },
    });
  }
});

test('unexpected getters retain their original error and evaluation order', () => {
  const failure = new Error('unexpected getter failure', { cause: new Error('cause') });
  expect(() => canonicalizeOpenAIResponsesPayload({ get model() { throw failure; } })).toThrow(failure);
  expect(() => canonicalizeOpenAIResponsesPayload({ model: 'm', input: [null], get metadata() { throw failure; } })).toThrow(failure);
});

test('preserves LazyText leaves in shorthand string input and implicit EasyInputMessage fields', () => {
  const makeLazy = (fileKey: string) => createLazyText([{
    kind: 'blob',
    blob: {
      fileKey,
      encoding: 'utf8',
      rawByteLength: 40_000,
      textByteLength: 40_000,
      jsonEscapedByteLength: 40_000,
      sha256: 'a'.repeat(64),
      jsonEscapedPolyHash: { hash: 1n, byteLength: 40_000 },
    },
  }]);

  const lazyInput = makeLazy('k-input');
  const shorthand = canonicalizeOpenAIResponsesPayload({ model: 'gpt-test', input: lazyInput });
  expect('payload' in shorthand).toBe(true);
  if (!('payload' in shorthand)) throw new Error('expected canonical payload');
  expect(shorthand.payload.input).toHaveLength(1);
  expect(shorthand.payload.input[0]).toEqual({ type: 'message', role: 'user', content: lazyInput });
  expect(isLazyText((shorthand.payload.input[0] as { content: unknown }).content)).toBe(true);

  const lazyContent = makeLazy('k-content');
  const lazyText = makeLazy('k-text');
  const lazyImageUrl = createLazyText([
    { kind: 'inline', text: 'data:image/png;base64,' },
    {
      kind: 'blob',
      blob: {
        fileKey: 'k-img',
        encoding: 'base64-binary',
        rawByteLength: 30_000,
        textByteLength: 40_000,
        jsonEscapedByteLength: 40_000,
        sha256: 'b'.repeat(64),
        jsonEscapedPolyHash: { hash: 2n, byteLength: 40_000 },
      },
    },
  ]);

  const implicit = canonicalizeOpenAIResponsesPayload({
    model: 'gpt-test',
    input: [
      { role: 'user', content: lazyContent },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: lazyText },
          { type: 'input_image', image_url: lazyImageUrl },
        ],
      },
    ],
  });
  expect('payload' in implicit).toBe(true);
  if (!('payload' in implicit)) throw new Error('expected canonical payload');
  expect(implicit.payload.input[0]).toEqual({ type: 'message', role: 'user', content: lazyContent });
  expect(implicit.payload.input[1]).toEqual({
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_text', text: lazyText },
      { type: 'input_image', image_url: lazyImageUrl },
    ],
  });
});
