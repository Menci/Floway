import { expect, test } from 'vitest';

import {
  attachCacheControlMarkers,
  compressChatCompletionsInlineImages,
  deriveChatCompletionsHeaders,
  splitGeminiToolCallContent,
} from '../../../../../src/pipelines/chat/openai-chat-completions/lib/payload.ts';
import { getHeader } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsToolCall,
} from '@floway-dev/protocols/openai-chat-completions';
import { assert, assertEquals } from '@floway-dev/test-utils';

const fixedProcessor: ImageProcessor = {
  compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
};

const toolCall: OpenAIChatCompletionsToolCall = {
  id: 'call_1',
  type: 'function',
  function: { name: 'check_job', arguments: '{}' },
};

const markedIndexes = (messages: readonly OpenAIChatCompletionsMessage[]): number[] =>
  messages.flatMap((m, i) => ((m as { copilot_cache_control?: unknown }).copilot_cache_control ? [i] : []));

test('compressChatCompletionsInlineImages rewrites base64 image_url copy-on-write across all message roles', async () => {
  const textPart = { type: 'text' as const, text: 'look' };
  const imagePart = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' as const } };
  const toolImageMessage = {
    role: 'tool',
    tool_call_id: 'call_1',
    content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }],
  } as unknown as OpenAIChatCompletionsMessage;
  const untouchedMessage: OpenAIChatCompletionsMessage = {
    role: 'user',
    content: [{ type: 'image_url', image_url: { url: 'https://example.com/cat.png' } }],
  };
  const payload: OpenAIChatCompletionsPayloadEx = {
    messages: [
      { role: 'user', content: [textPart, imagePart] },
      toolImageMessage,
      untouchedMessage,
    ],
  };

  const result = await compressChatCompletionsInlineImages(payload, 'gpt-test', fixedProcessor);

  const rewrittenUser = result.messages[0]!.content;
  if (!Array.isArray(rewrittenUser) || rewrittenUser[1]?.type !== 'image_url') {
    throw new Error('expected rewritten user image');
  }
  assertEquals(rewrittenUser[1].image_url.url, 'data:image/webp;base64,AQID');
  assertEquals(rewrittenUser[1].image_url.detail, 'high');
  assertEquals(imagePart.image_url.url, 'data:image/png;base64,AAAA');
  assert(rewrittenUser[0] === textPart);

  const rewrittenTool = result.messages[1]!.content as Array<{ type: string; image_url?: { url: string } }>;
  assertEquals(rewrittenTool[0]?.image_url?.url, 'data:image/webp;base64,AQID');
  assert(result.messages[1] !== toolImageMessage);
  assert(result.messages[2] === untouchedMessage);
});

test('splitGeminiToolCallContent splits Gemini assistant string and array content from tool_calls while preserving reasoning_opaque on tool_calls', () => {
  const assistant: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    name: 'worker',
    content: 'Progress update before calling the tool.',
    tool_calls: [toolCall],
    reasoning_text: '**Checking status**',
    reasoning_opaque: 'opaque-thought-signature',
  };
  const originalMessages: OpenAIChatCompletionsMessage[] = [
    { role: 'user', content: 'Check the job' },
    assistant,
    { role: 'tool', tool_call_id: 'call_1', content: '{"status":"running"}' },
  ];

  const split = splitGeminiToolCallContent({ messages: originalMessages }, 'gemini-4-neon');
  expect(originalMessages).toHaveLength(3);
  expect(split.messages).toEqual([
    { role: 'user', content: 'Check the job' },
    { role: 'assistant', name: 'worker', content: 'Progress update before calling the tool.' },
    {
      role: 'assistant',
      name: 'worker',
      content: null,
      tool_calls: [toolCall],
      reasoning_text: '**Checking status**',
      reasoning_opaque: 'opaque-thought-signature',
    },
    { role: 'tool', tool_call_id: 'call_1', content: '{"status":"running"}' },
  ]);

  const parts = [{ type: 'text' as const, text: 'Array progress update.' }];
  const arraySplit = splitGeminiToolCallContent({
    messages: [
      { role: 'user', content: 'Run check' },
      { role: 'assistant', content: parts, tool_calls: [toolCall] },
    ],
  }, 'gemini-4-neon');
  expect(arraySplit.messages).toEqual([
    { role: 'user', content: 'Run check' },
    { role: 'assistant', content: parts },
    { role: 'assistant', content: null, tool_calls: [toolCall] },
  ]);

  // Non-Gemini and already-empty/no-tool-call messages pass through untouched by reference.
  const combinedPayload: OpenAIChatCompletionsPayloadEx = {
    messages: [{ role: 'assistant', content: 'Checking now.', tool_calls: [toolCall] }],
  };
  expect(splitGeminiToolCallContent(combinedPayload, 'gpt-4.1')).toBe(combinedPayload);

  const noSplitPayload: OpenAIChatCompletionsPayloadEx = {
    messages: [
      { role: 'assistant', content: null, tool_calls: [toolCall] },
      { role: 'assistant', content: '', tool_calls: [toolCall] },
      { role: 'assistant', content: [], tool_calls: [toolCall] },
      { role: 'assistant', content: 'Final answer.' },
      { role: 'assistant', content: 'No calls.', tool_calls: [] },
    ],
  };
  expect(splitGeminiToolCallContent(noSplitPayload, 'gemini-4-neon')).toBe(noSplitPayload);
});

test('attachCacheControlMarkers tags first two systems and last two non-systems copy-on-write without mutating inputs', () => {
  const sysA: OpenAIChatCompletionsMessage = { role: 'system', content: 'system A' };
  const middle: OpenAIChatCompletionsMessage = { role: 'user', content: 'user 1' };
  const last: OpenAIChatCompletionsMessage = { role: 'assistant', content: 'assistant 2' };
  const payload: OpenAIChatCompletionsPayloadEx = {
    messages: [
      sysA,
      { role: 'system', content: 'system B' },
      middle,
      { role: 'assistant', content: 'assistant 1' },
      { role: 'user', content: 'user 2' },
      last,
    ],
  };

  const result = attachCacheControlMarkers(payload);
  assertEquals(markedIndexes(result.messages), [0, 1, 4, 5]);
  assertEquals('copilot_cache_control' in sysA, false);
  assertEquals('copilot_cache_control' in last, false);
  assert(result.messages[2] === middle);

  const emptyPayload: OpenAIChatCompletionsPayloadEx = {
    messages: [
      { role: 'system', content: '' },
      { role: 'user', content: '' },
    ],
  };
  assert(attachCacheControlMarkers(emptyPayload) === emptyPayload);
});

test('deriveChatCompletionsHeaders derives x-initiator and copilot-vision-request from final messages', () => {
  const toolHeaders = deriveChatCompletionsHeaders([
    { role: 'user', content: 'do the thing' },
    { role: 'assistant', content: null, tool_calls: [toolCall] },
    { role: 'tool', tool_call_id: 'call_1', content: 'done' },
  ]);
  assertEquals(getHeader(toolHeaders, 'x-initiator'), 'agent');
  assertEquals(getHeader(toolHeaders, 'copilot-vision-request'), undefined);

  const visionUserHeaders = deriveChatCompletionsHeaders([
    { role: 'tool', tool_call_id: 'call_1', content: 'done' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Image output from tool call call_1:' },
        { type: 'image_url', image_url: { url: 'https://example.com/user.png' } },
      ],
    },
  ]);
  assertEquals(getHeader(visionUserHeaders, 'x-initiator'), 'user');
  assertEquals(getHeader(visionUserHeaders, 'copilot-vision-request'), 'true');
});
