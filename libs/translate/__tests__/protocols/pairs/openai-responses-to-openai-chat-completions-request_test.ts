import { test } from 'vitest';

import { TranslateInputException } from '../../../src/shared/input-error.ts';
import { buildTargetPayloadFor, pairs } from '../../composition/helpers.ts';
import { createTestSidecarCodec } from '../../round-trip/sidecar-codec.ts';
import type { OpenAIChatCompletionsAssistantMessageEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload, OpenAIResponsesToolChoice } from '@floway-dev/protocols/openai-responses';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

const buildWithTestSidecar = async (payload: CanonicalOpenAIResponsesPayload) => {
  const streamed = { ...payload, stream: true };
  return {
    target: await buildTargetPayloadFor(pairs.responsesToChat[0], pairs.responsesToChat[1], streamed, { sidecarCodec: createTestSidecarCodec() }),
  };
};

test('translates inline input_audio in user messages and tool outputs and rejects unsupported formats or URLs', async () => {
  const { target } = await buildWithTestSidecar({
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Listen' },
          { type: 'input_audio', audio_url: 'data:audio/wav;base64,d2F2' },
          { type: 'input_audio', audio_url: 'data:audio/mpeg;base64,bXAz' },
        ],
      },
      { type: 'function_call', call_id: 'call_rec', name: 'record', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: 'call_rec',
        output: [{ type: 'input_audio', audio_url: 'data:audio/wav;base64,Y2xpcA==' }],
      },
    ],
  });
  assertEquals(target.messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Listen' },
        { type: 'input_audio', input_audio: { data: 'd2F2', format: 'wav' } },
        { type: 'input_audio', input_audio: { data: 'bXAz', format: 'mp3' } },
      ],
    },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_rec', type: 'function', function: { name: 'record', arguments: '{}' } }],
    },
    {
      role: 'tool',
      tool_call_id: 'call_rec',
      content: 'Audio output is attached in the following user message.',
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Audio output from tool call call_rec:' },
        { type: 'input_audio', input_audio: { data: 'Y2xpcA==', format: 'wav' } },
      ],
    },
  ]);

  await assertRejects(
    () => buildWithTestSidecar({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_audio', audio_url: 'data:audio/ogg;base64,b2dn' }] }],
    }),
    TranslateInputException,
  );
  await assertRejects(
    () => buildWithTestSidecar({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_audio', audio_url: 'https://example.com/clip.wav' }] }],
    }),
    TranslateInputException,
  );
});

test('preserves a refusal-only assistant turn between client turns', async () => {
  const { target } = await buildWithTestSidecar({
    input: [
      { type: 'message', role: 'user', content: 'Q' },
      { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'Cannot help.' }] },
      { type: 'message', role: 'user', content: 'Why?' },
    ],
  });
  assertEquals(target.messages, [
    { role: 'user', content: 'Q' },
    { role: 'assistant', content: '', refusal: 'Cannot help.' },
    { role: 'user', content: 'Why?' },
  ]);
});

test('buildTargetPayload merges adjacent assistant reasoning text and tool calls', async () => {
  const result = await buildWithTestSidecar({
    input: [
      { type: 'message', role: 'user', content: 'Hi' },
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: 'trace' }],
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Hello' }],
      },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'lookup',
        arguments: '{"q":"x"}',
        status: 'completed',
      },
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: '42',
      },
    ],
    instructions: 'system prompt',
    temperature: 0.7,
    top_p: 0.8,
    max_output_tokens: 256,
    tools: null,
    tool_choice: 'auto',
    metadata: { trace_id: 'trace_123' },
    stream: false,
    store: false,
    parallel_tool_calls: true,
    text: {
      format: {
        type: 'json_schema',
        name: 'shape',
        strict: true,
        schema: { type: 'object' },
      },
    },
    prompt_cache_key: 'cache-key',
    safety_identifier: 'safe-id',
    reasoning: { effort: 'medium' },
  });

  assertEquals(result.target.max_completion_tokens, 256);
  assertEquals('max_tokens' in result.target, false);
  assertEquals(result.target.metadata, { trace_id: 'trace_123' });
  assertEquals(result.target.store, false);
  assertEquals(result.target.parallel_tool_calls, true);
  assertEquals(result.target.response_format, {
    type: 'json_schema',
    json_schema: {
      name: 'shape',
      strict: true,
      schema: { type: 'object' },
    },
  });
  assertEquals(result.target.prompt_cache_key, 'cache-key');
  assertEquals(result.target.safety_identifier, 'safe-id');
  assertEquals(result.target.reasoning_effort, 'medium');
  assertEquals(result.target.messages, [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'Hi' },
    {
      role: 'assistant',
      content: 'Hello',
      reasoning_text: 'trace',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: {
            name: 'lookup',
            arguments: '{"q":"x"}',
          },
        },
      ],
    } as OpenAIChatCompletionsAssistantMessageEx,
    {
      role: 'tool',
      tool_call_id: 'call_1',
      content: '42',
    },
  ]);
});

test('buildTargetPayload emits native Chat Completions custom tools and custom tool_choice', async () => {
  const result = await buildWithTestSidecar({
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    instructions: null,
    temperature: null,
    top_p: null,
    max_output_tokens: null,
    tools: [
      {
        type: 'custom',
        name: 'apply_patch',
        description: 'apply a patch',
        format: { type: 'grammar', syntax: 'lark', definition: 'start: "ok"' },
      },
      {
        type: 'custom',
        name: 'raw_text',
        format: { type: 'text' },
      },
    ],
    tool_choice: { type: 'custom' as const, name: 'apply_patch' },
    metadata: null,
    stream: null,
    store: null,
    parallel_tool_calls: null,
    text: null,
  });

  assertEquals(result.target.tools, [
    {
      type: 'custom',
      custom: {
        name: 'apply_patch',
        description: 'apply a patch',
        format: {
          type: 'grammar',
          grammar: {
            syntax: 'lark',
            definition: 'start: "ok"',
          },
        },
      },
    },
    {
      type: 'custom',
      custom: {
        name: 'raw_text',
        format: { type: 'text' },
      },
    },
  ]);
  assertEquals(result.target.tool_choice, { type: 'custom', custom: { name: 'apply_patch' } });
});

test.each([
  { name: 'text array', output: [{ type: 'input_text' as const, text: 'first\n' }, { type: 'input_text' as const, text: 'second' }], expected: 'first\nsecond' },
])('buildTargetPayload projects custom_tool_call history with $name output into native custom tool_calls shape', async ({ output, expected }) => {
  const result = await buildWithTestSidecar({
    input: [
      { type: 'message', role: 'user', content: 'apply this patch' },
      {
        type: 'custom_tool_call',
        call_id: 'call_1',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** End Patch',
      },
      {
        type: 'custom_tool_call_output',
        call_id: 'call_1',
        output,
      },
    ],
    instructions: null,
    temperature: null,
    top_p: null,
    max_output_tokens: null,
    tools: [{ type: 'custom', name: 'apply_patch' }],
    tool_choice: 'auto' as OpenAIResponsesToolChoice,
    metadata: null,
    stream: null,
    store: null,
    parallel_tool_calls: null,
    text: null,
  });

  const assistant = result.target.messages.find(m => m.role === 'assistant');
  if (!assistant) throw new Error('expected assistant message');
  assertEquals(assistant.tool_calls?.[0], {
    id: 'call_1',
    type: 'custom',
    custom: {
      name: 'apply_patch',
      input: '*** Begin Patch\n*** End Patch',
    },
  });

  const tool = result.target.messages.find(m => m.role === 'tool');
  assertEquals(tool, {
    role: 'tool',
    tool_call_id: 'call_1',
    content: expected,
  });
});

test('buildTargetPayload lifts input_file from custom_tool_call_output', async () => {
  const result = await buildWithTestSidecar({
    input: [
      { type: 'custom_tool_call', call_id: 'call_1', name: 'lookup', input: '{}' },
      { type: 'custom_tool_call_output', call_id: 'call_1', output: [{ type: 'input_file', file_id: 'file_1', filename: 'result.txt' }] },
    ],
  });
  assertEquals(result.target.messages.at(-1)?.content, [
    { type: 'text', text: 'File output from tool call call_1:' },
    { type: 'file', file: { file_id: 'file_1', filename: 'result.txt' } },
  ]);
});

test('buildTargetPayload keeps parallel tool outputs contiguous when developer and user messages interleave', async () => {
  const result = await buildWithTestSidecar({
    input: [
      { type: 'message', role: 'user', content: 'Inspect both images' },
      { type: 'function_call', call_id: 'call_img_1', name: 'view_image', arguments: '{"path":"a.png"}', status: 'completed' },
      { type: 'function_call', call_id: 'call_img_2', name: 'view_image', arguments: '{"path":"b.png"}', status: 'completed' },
      {
        type: 'function_call_output',
        call_id: 'call_img_1',
        output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'original' }],
      },
      { type: 'message', role: 'developer', content: '<image_resize_notice>a.png resized</image_resize_notice>' },
      {
        type: 'function_call_output',
        call_id: 'call_img_2',
        output: [
          { type: 'input_text', text: 'loaded b.png' },
          { type: 'input_image', image_url: 'data:image/png;base64,BBBB', detail: 'high' },
        ],
      },
      { type: 'message', role: 'user', content: 'Compare them' },
    ],
  });

  assertEquals(result.target.messages, [
    { role: 'user', content: 'Inspect both images' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_img_1', type: 'function', function: { name: 'view_image', arguments: '{"path":"a.png"}' } },
        { id: 'call_img_2', type: 'function', function: { name: 'view_image', arguments: '{"path":"b.png"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_img_1', content: 'Image output is attached in the following user message.' },
    { role: 'tool', tool_call_id: 'call_img_2', content: 'loaded b.png' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Image output from tool call call_img_1:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'original' } },
        { type: 'text', text: 'Image output from tool call call_img_2:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB', detail: 'high' } },
      ],
    },
    { role: 'developer', content: '<image_resize_notice>a.png resized</image_resize_notice>' },
    { role: 'user', content: 'Compare them' },
  ]);
});
