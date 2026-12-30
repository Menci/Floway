import { expect, test } from 'vitest';

import {
  canonicalizeOpenAIResponsesPayload,
  toOpenAIResponsesInputTokensPayloadShape,
} from '@floway-dev/protocols/openai-responses';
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

test('allowOmittedInput canonicalizes absent or null input to an empty array without relaxing default behavior', () => {
  expect(canonicalizeOpenAIResponsesPayload({ model: 'gpt-test' })).toEqual({
    error: { message: expect.any(String), param: 'input' },
  });

  for (const wire of [{ model: 'gpt-test' }, { model: 'gpt-test', input: null }]) {
    assertEquals(canonicalizeOpenAIResponsesPayload(wire, { allowOmittedInput: true }), {
      model: 'gpt-test',
      payload: { input: [] },
    });
  }
});

test('toOpenAIResponsesInputTokensPayloadShape retains InputTokenCountParams fields and drops generate-only fields', () => {
  const projected = toOpenAIResponsesInputTokensPayloadShape({
    input: [{ type: 'message', role: 'user', content: 'hello' }],
    instructions: 'Be brief.',
    conversation: 'conv_1',
    previous_response_id: 'resp_prev',
    parallel_tool_calls: false,
    personality: 'concise',
    reasoning: { effort: 'high' },
    text: { verbosity: 'low' },
    tool_choice: 'auto',
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' }, strict: null }],
    truncation: 'auto',
    stream: true,
    store: false,
    max_output_tokens: 1024,
    temperature: 0.7,
    service_tier: 'priority',
    prompt_cache_key: 'cache_1',
    metadata: { trace: '1' },
  });

  assertEquals(projected, {
    input: [{ type: 'message', role: 'user', content: 'hello' }],
    instructions: 'Be brief.',
    conversation: 'conv_1',
    previous_response_id: 'resp_prev',
    parallel_tool_calls: false,
    personality: 'concise',
    reasoning: { effort: 'high' },
    text: { verbosity: 'low' },
    tool_choice: 'auto',
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' }, strict: null }],
    truncation: 'auto',
  });
});
