import { afterEach, expect, test, vi } from 'vitest';

import {
  allocateLoweredCustomToolName,
  buildCustomToolInputSchema,
  unwrapCustomToolInput,
  wrapCustomToolInput,
} from '../../src/lowering/custom-tool.ts';
import {
  createOpenAIChatCompletionsCustomToolStreamRestorer,
  createOpenAIResponsesCustomToolStreamRestorer,
  lowerOpenAIChatCompletionsCustomTools,
  lowerOpenAIResponsesCustomTools,
  restoreOpenAIResponsesCustomToolCompactionOutput,
} from '../../src/lowering/index.ts';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { assert, assertEquals } from '@floway-dev/test-utils';

afterEach(() => { vi.restoreAllMocks(); });

test('buildCustomToolInputSchema encodes text, regex, lark, and custom syntax formats', () => {
  assertEquals(buildCustomToolInputSchema(undefined), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string' } },
  });
  assertEquals(buildCustomToolInputSchema({ type: 'text' }), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string' } },
  });
  assertEquals(buildCustomToolInputSchema({ type: 'grammar', syntax: 'regex', definition: '^[a-z]+$' }), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string', description: 'Regex: ^[a-z]+$' } },
  });
  assertEquals(buildCustomToolInputSchema({ type: 'grammar', syntax: 'lark', definition: 'start: "ok"' }), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string', description: 'Lark grammar: start: "ok"' } },
  });
});

test('wrapCustomToolInput and unwrapCustomToolInput round-trip string input and preserve malformed wrappers verbatim', () => {
  assertEquals(unwrapCustomToolInput(wrapCustomToolInput('*** Begin Patch\n*** End Patch')), '*** Begin Patch\n*** End Patch');
  assertEquals(unwrapCustomToolInput(''), '');
  assertEquals(unwrapCustomToolInput('{not-json'), '{not-json');

  vi.spyOn(console, 'warn').mockImplementation(() => {});
  assertEquals(unwrapCustomToolInput('{"other":1}'), '{"other":1}');
  assertEquals(unwrapCustomToolInput('{"input":123}'), '{"input":123}');
});

test('allocateLoweredCustomToolName keeps bare names unless a function collides and stays within 64 characters', () => {
  const fnNames = new Set(['edit']);
  const taken = new Set(['edit']);
  assertEquals(allocateLoweredCustomToolName('apply_patch', fnNames, taken), 'apply_patch');
  assertEquals(allocateLoweredCustomToolName('edit', fnNames, taken), 'edit_2');
  assertEquals(allocateLoweredCustomToolName('edit', fnNames, taken), 'edit_3');

  const maxLenName = 'a'.repeat(64);
  const longFnNames = new Set([maxLenName]);
  const longTaken = new Set([maxLenName]);
  const longAlias = allocateLoweredCustomToolName(maxLenName, longFnNames, longTaken);
  expect(longAlias).not.toBe(maxLenName);
  expect(longAlias.length).toBeLessThanOrEqual(64);
});

test('OpenAI Responses custom-tool lowering and restoration handles collisions, streams, and compaction', () => {
  const payload: CanonicalOpenAIResponsesPayload = {
    input: [
      { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_1', name: 'edit', input: 'patch' },
      { type: 'custom_tool_call_output', call_id: 'call_1', output: 'ok' },
    ],
    tools: [
      { type: 'function', name: 'edit', parameters: { type: 'object' } },
      { type: 'custom', name: 'edit', description: 'Freeform edit', format: { type: 'text' } },
    ],
    tool_choice: { type: 'custom', name: 'edit' },
  };
  const lowered = lowerOpenAIResponsesCustomTools(payload);
  assert(lowered.kind === 'rewritten');
  assertEquals(lowered.payload.tool_choice, { type: 'function', name: 'edit_2' });
  assertEquals(lowered.payload.input, [
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'edit_2', arguments: '{"input":"patch"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
  ]);

  const restoreEvent = createOpenAIResponsesCustomToolStreamRestorer(lowered.plan);
  const restored = restoreEvent({
    type: 'response.output_item.done',
    output_index: 0,
    item: { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'edit_2', arguments: '{"input":"hello"}', status: 'completed' },
  } as OpenAIResponsesStreamEventEx);
  assertEquals(restored, [{
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      type: 'custom_tool_call',
      id: 'ctc_2',
      call_id: 'call_2',
      name: 'edit',
      input: 'hello',
      status: 'completed',
    },
  }]);

  const compactionInput: OpenAIResponsesCompactionResultEx = {
    id: 'cmp_1',
    object: 'response.compaction',
    created_at: 1,
    output: [
      { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'edit_2', arguments: '{"input":"hello"}' },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  const compacted = restoreOpenAIResponsesCustomToolCompactionOutput(compactionInput, lowered.plan);
  assertEquals(compacted.output, [
    { type: 'custom_tool_call', id: 'ctc_2', call_id: 'call_2', name: 'edit', input: 'hello' },
  ]);
});

test('OpenAI Chat Completions custom-tool lowering rewrites declarations, selectors, history, and preserves extra fields', () => {
  const payload: OpenAIChatCompletionsPayloadEx = {
    stream: true,
    messages: [
      { role: 'user', content: 'apply patch' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'custom',
            custom: { name: 'edit', input: 'raw patch' },
            extra_content: { thought_signature: 'sig_1' },
          },
          {
            id: 'call_2',
            type: 'function',
            function: { name: 'edit', arguments: '{"path":"a"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'applied' },
    ],
    tools: [
      { type: 'function', function: { name: 'edit', parameters: { type: 'object' } } },
      {
        type: 'custom',
        custom: {
          name: 'edit',
          description: 'Apply freeform patch',
          format: { type: 'grammar', grammar: { syntax: 'lark', definition: 'start: "ok"' } },
        },
      },
    ],
    tool_choice: {
      type: 'allowed_tools',
      allowed_tools: {
        mode: 'required',
        tools: [{ type: 'custom', custom: { name: 'edit' } }, { type: 'function', function: { name: 'edit' } }],
      },
    },
  };

  const lowered = lowerOpenAIChatCompletionsCustomTools(payload);
  assert(lowered.kind === 'rewritten');
  assertEquals(lowered.payload.tools, [
    { type: 'function', function: { name: 'edit', parameters: { type: 'object' } } },
    {
      type: 'function',
      function: {
        name: 'edit_2',
        description: 'Apply freeform patch',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['input'],
          properties: { input: { type: 'string', description: 'Lark grammar: start: "ok"' } },
        },
        strict: false,
      },
    },
  ]);
  assertEquals(lowered.payload.tool_choice, {
    type: 'allowed_tools',
    allowed_tools: {
      mode: 'required',
      tools: [{ type: 'function', function: { name: 'edit_2' } }, { type: 'function', function: { name: 'edit' } }],
    },
  });

  const assistant = lowered.payload.messages[1];
  assert(assistant.role === 'assistant');
  assertEquals(assistant.tool_calls, [
    {
      id: 'call_1',
      type: 'function',
      function: { name: 'edit_2', arguments: '{"input":"raw patch"}' },
      extra_content: { thought_signature: 'sig_1' },
    },
    {
      id: 'call_2',
      type: 'function',
      function: { name: 'edit', arguments: '{"path":"a"}' },
    },
  ]);

  expect(lowerOpenAIChatCompletionsCustomTools({
    stream: true,
    messages: [],
    tools: [{ type: 'custom', custom: { name: 'bad', format: { type: 'unknown' } as never } }],
  })).toMatchObject({ kind: 'error', param: 'tools[0].custom.format' });
});

const chatChunk = (
  tool_calls: NonNullable<OpenAIChatCompletionsStreamEvent['choices'][number]['delta']['tool_calls']>,
  finish_reason: string | null = null,
): OpenAIChatCompletionsStreamEvent => ({
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'model',
  choices: [{ index: 0, delta: { tool_calls }, finish_reason }],
});

const toolCallDeltasOf = (events: readonly unknown[]) =>
  (events as OpenAIChatCompletionsStreamEvent[]).map(event => ({
    tool_calls: event.choices[0]?.delta.tool_calls,
    finish_reason: event.choices[0]?.finish_reason,
  }));

test('OpenAI Chat Completions stream restorer handles multi-chunk, late-name, parallel mixed calls, and EOF flush', () => {
  const lowered = lowerOpenAIChatCompletionsCustomTools({
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [
      { type: 'custom', custom: { name: 'patch' } },
      { type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } },
    ],
  });
  assert(lowered.kind === 'rewritten');

  const restorer = createOpenAIChatCompletionsCustomToolStreamRestorer(lowered.plan);
  assertEquals(toolCallDeltasOf(restorer.push(chatChunk([
    { index: 0, id: 'call_0', type: 'function', function: { name: 'patch', arguments: '{"input":' } },
  ]))), [{
    tool_calls: [{ index: 0, id: 'call_0', type: 'custom', custom: { name: 'patch', input: '' } }],
    finish_reason: null,
  }]);

  assertEquals(restorer.push(chatChunk([
    { index: 0, function: { arguments: '"line1\\nline2"}' } },
  ])), []);

  assertEquals(toolCallDeltasOf(restorer.push(chatChunk([
    { index: 1, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } },
  ]))), [{
    tool_calls: [{ index: 1, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }],
    finish_reason: null,
  }]);

  assertEquals(restorer.push(chatChunk([
    { index: 2, id: 'call_2', type: 'function', function: { arguments: '{"input":"late"}' } },
  ])), []);

  assertEquals(toolCallDeltasOf(restorer.push(chatChunk([
    { index: 2, function: { name: 'patch' } },
  ], 'tool_calls'))), [
    {
      tool_calls: [
        { index: 2, id: 'call_2', type: 'custom', custom: { name: 'patch', input: 'late' } },
        { index: 0, custom: { input: 'line1\nline2' } },
      ],
      finish_reason: null,
    },
    {
      tool_calls: undefined,
      finish_reason: 'tool_calls',
    },
  ]);
  assertEquals(restorer.flush(), []);

  const eofRestorer = createOpenAIChatCompletionsCustomToolStreamRestorer(lowered.plan);
  eofRestorer.push(chatChunk([
    { index: 0, id: 'call_eof', type: 'function', function: { name: 'patch', arguments: '{broken' } },
  ]));
  assertEquals(toolCallDeltasOf(eofRestorer.flush()), [{
    tool_calls: [{ index: 0, custom: { input: '{broken' } }],
    finish_reason: null,
  }]);
});

test('OpenAI Chat Completions stream restorer drains unresolved before native custom, merges terminal metadata, avoids duplicating choice extras, and drops state on in-band error', () => {
  const lowered = lowerOpenAIChatCompletionsCustomTools({
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'custom', custom: { name: 'patch' } }],
  });
  assert(lowered.kind === 'rewritten');

  const nativeRestorer = createOpenAIChatCompletionsCustomToolStreamRestorer(lowered.plan);
  assertEquals(nativeRestorer.push(chatChunk([{ index: 0, id: 'call_native' }])), []);
  assertEquals(toolCallDeltasOf(nativeRestorer.push(chatChunk([
    { index: 0, type: 'custom', custom: { name: 'external', input: 'raw' } },
  ]))), [{
    tool_calls: [
      { index: 0, id: 'call_native' },
      { index: 0, type: 'custom', custom: { name: 'external', input: 'raw' } },
    ],
    finish_reason: null,
  }]);
  assertEquals(nativeRestorer.flush(), []);

  const terminalRestorer = createOpenAIChatCompletionsCustomToolStreamRestorer(lowered.plan);
  terminalRestorer.push(chatChunk([
    { index: 0, id: 'call_meta', type: 'function', function: { name: 'patch', arguments: '{"input":"he' } },
  ]));
  const terminalOut = terminalRestorer.push({
    id: 'chatcmpl_1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'model',
    choices: [{
      index: 0,
      delta: { tool_calls: [{ index: 0, extra_sig: 'sig_1', function: { arguments: 'llo"}' } } as never] },
      finish_reason: 'tool_calls',
      content_filter_results: { hate: { filtered: false } },
    } as never],
  }) as Array<OpenAIChatCompletionsStreamEvent & { choices: Array<Record<string, unknown>> }>;
  assertEquals(terminalOut.length, 2);
  assertEquals(terminalOut[0]!.choices[0], {
    index: 0,
    delta: { tool_calls: [{ extra_sig: 'sig_1', index: 0, custom: { input: 'hello' } }] },
    finish_reason: null,
    logprobs: null,
  });
  assertEquals(terminalOut[1]!.choices[0], {
    index: 0,
    delta: {},
    finish_reason: 'tool_calls',
    content_filter_results: { hate: { filtered: false } },
  });

  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const errorRestorer = createOpenAIChatCompletionsCustomToolStreamRestorer(lowered.plan);
  errorRestorer.push(chatChunk([
    { index: 0, id: 'call_err', type: 'function', function: { name: 'patch', arguments: '{"input":"trun' } },
  ]));
  const errorEvent = { error: { message: 'upstream failed', type: 'server_error' } };
  assertEquals(errorRestorer.push(errorEvent), [errorEvent]);
  assertEquals(errorRestorer.flush(), []);
  expect(warnSpy).not.toHaveBeenCalled();
});

test('custom-tool lowering rejects undeclared custom tool_choice only when it collides with a declared function tool', () => {
  expect(lowerOpenAIChatCompletionsCustomTools({
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'edit', parameters: { type: 'object' } } }],
    tool_choice: { type: 'custom', custom: { name: 'edit' } },
  })).toMatchObject({ kind: 'error', param: 'tool_choice' });

  expect(lowerOpenAIChatCompletionsCustomTools({
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'edit', parameters: { type: 'object' } } }],
    tool_choice: {
      type: 'allowed_tools',
      allowed_tools: {
        mode: 'required',
        tools: [{ type: 'custom', custom: { name: 'edit' } }],
      },
    },
  })).toMatchObject({ kind: 'error', param: 'tool_choice.allowed_tools.tools[0]' });

  const chatPassthrough = lowerOpenAIChatCompletionsCustomTools({
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'other', parameters: { type: 'object' } } }],
    tool_choice: { type: 'custom', custom: { name: 'missing' } },
  });
  assert(chatPassthrough.kind === 'rewritten');
  assertEquals(chatPassthrough.payload.tool_choice, { type: 'function', function: { name: 'missing' } });

  expect(lowerOpenAIResponsesCustomTools({
    input: [],
    tools: [{ type: 'function', name: 'edit', parameters: { type: 'object' } }],
    tool_choice: { type: 'custom', name: 'edit' },
  })).toMatchObject({ kind: 'error', param: 'tool_choice' });

  expect(lowerOpenAIResponsesCustomTools({
    input: [],
    tools: [{ type: 'namespace', name: 'fs', description: 'File tools', tools: [{ type: 'function', name: 'edit', parameters: { type: 'object' } }] }],
    tool_choice: {
      type: 'allowed_tools',
      mode: 'required',
      tools: [{ type: 'custom', name: 'fs.edit' }],
    },
  })).toMatchObject({ kind: 'error', param: 'tool_choice.tools[0]' });

  const responsesPassthrough = lowerOpenAIResponsesCustomTools({
    input: [],
    tools: [{ type: 'function', name: 'other', parameters: { type: 'object' } }],
    tool_choice: { type: 'custom', name: 'missing' },
  });
  assert(responsesPassthrough.kind === 'rewritten');
  assertEquals(responsesPassthrough.payload.tool_choice, { type: 'function', name: 'missing' });
});
