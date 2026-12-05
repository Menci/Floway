import { expect, test } from 'vitest';

import type { CopilotCacheableMessage } from '../../../src/interceptors/openai-chat-completions/attach-cache-control-markers.ts';
import { COPILOT_OPENAI_CHAT_COMPLETIONS_BOUNDARY } from '../../../src/interceptors/openai-chat-completions/index.ts';
import { withGeminiToolCallContentSplit } from '../../../src/interceptors/openai-chat-completions/split-gemini-tool-call-content.ts';
import type { OpenAIChatCompletionsBoundaryCtx } from '../../../src/interceptors/openai-chat-completions/types.ts';
import { runInterceptors } from '@floway-dev/interceptor';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsStreamEvent,
  OpenAIChatCompletionsToolCall,
} from '@floway-dev/protocols/openai-chat-completions';
import { stubUpstreamModel, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { eventResult, type ExecuteResult } from '@floway-dev/upstream';

const stubRequest = {};

const okEvents = (): Promise<ExecuteResult<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>> =>
  Promise.resolve(eventResult((async function* (): AsyncGenerator<ProtocolFrame<OpenAIChatCompletionsStreamEvent>> {})(), testTelemetryModelIdentity));

const toolCall: OpenAIChatCompletionsToolCall = {
  id: 'call_1',
  type: 'function',
  function: { name: 'check_job', arguments: '{}' },
};

const invocation = (
  messages: OpenAIChatCompletionsMessage[],
  modelOverrides: Partial<OpenAIChatCompletionsBoundaryCtx['model']> = {},
): OpenAIChatCompletionsBoundaryCtx => {
  const upstreamModelId = modelOverrides.upstreamModelId ?? 'gemini-4-neon';
  const id = modelOverrides.id ?? upstreamModelId;
  return {
    payload: { model: id, messages },
    headers: new Headers(),
    model: stubUpstreamModel({
      id,
      upstreamModelId,
      endpoints: { openaiChatCompletions: {} },
      ...modelOverrides,
    }),
  };
};

test('splits Gemini assistant string content from tool_calls while keeping reasoning_opaque on the tool-call message', async () => {
  const assistant: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    name: 'worker',
    content: 'Progress update before calling the tool.',
    tool_calls: [toolCall],
    reasoning_text: '**Checking status**\n\nNeed to poll the job.',
    reasoning_opaque: 'opaque-thought-signature',
  };
  const originalMessages: OpenAIChatCompletionsMessage[] = [
    { role: 'user', content: 'Check the job' },
    assistant,
    { role: 'tool', tool_call_id: 'call_1', content: '{"status":"running"}' },
  ];
  const ctx = invocation(originalMessages);

  await withGeminiToolCallContentSplit(ctx, stubRequest, okEvents);

  expect(originalMessages).toHaveLength(3);
  expect(ctx.payload.messages).toEqual([
    { role: 'user', content: 'Check the job' },
    { role: 'assistant', name: 'worker', content: 'Progress update before calling the tool.' },
    {
      role: 'assistant',
      name: 'worker',
      content: null,
      tool_calls: [toolCall],
      reasoning_text: '**Checking status**\n\nNeed to poll the job.',
      reasoning_opaque: 'opaque-thought-signature',
    },
    { role: 'tool', tool_call_id: 'call_1', content: '{"status":"running"}' },
  ]);
});

test('splits Gemini assistant array content from tool_calls', async () => {
  const parts = [{ type: 'text' as const, text: 'Array progress update.' }];
  const ctx = invocation([
    { role: 'user', content: 'Run check' },
    { role: 'assistant', content: parts, tool_calls: [toolCall] },
  ]);

  await withGeminiToolCallContentSplit(ctx, stubRequest, okEvents);

  expect(ctx.payload.messages).toEqual([
    { role: 'user', content: 'Run check' },
    { role: 'assistant', content: parts },
    { role: 'assistant', content: null, tool_calls: [toolCall] },
  ]);
});

test('leaves non-Gemini models unchanged and matches prefixed Gemini models by upstreamModelId', async () => {
  const combined: OpenAIChatCompletionsMessage[] = [
    { role: 'assistant', content: 'Checking now.', tool_calls: [toolCall] },
  ];
  const gptCtx = invocation(combined, { id: 'gpt-4.1', upstreamModelId: 'gpt-4.1' });
  await withGeminiToolCallContentSplit(gptCtx, stubRequest, okEvents);
  expect(gptCtx.payload.messages).toBe(combined);

  const prefixedGeminiCtx = invocation(combined, { id: 'copilot/gemini-4-neon', upstreamModelId: 'gemini-4-neon' });
  await withGeminiToolCallContentSplit(prefixedGeminiCtx, stubRequest, okEvents);
  expect(prefixedGeminiCtx.payload.messages).toEqual([
    { role: 'assistant', content: 'Checking now.' },
    { role: 'assistant', content: null, tool_calls: [toolCall] },
  ]);
});

test('leaves Gemini assistant messages unchanged when content or tool_calls is absent or empty', async () => {
  const messages: OpenAIChatCompletionsMessage[] = [
    { role: 'assistant', content: null, tool_calls: [toolCall] },
    { role: 'assistant', content: '', tool_calls: [toolCall] },
    { role: 'assistant', content: [], tool_calls: [toolCall] },
    { role: 'assistant', content: 'Final answer.' },
    { role: 'assistant', content: 'No calls.', tool_calls: [] },
  ];
  const ctx = invocation(messages);

  await withGeminiToolCallContentSplit(ctx, stubRequest, okEvents);

  expect(ctx.payload.messages).toBe(messages);
});

test('wires Gemini splitting before cache-control attachment in the Copilot Chat Completions boundary chain', async () => {
  const ctx = invocation([
    { role: 'user', content: 'Check the job' },
    {
      role: 'assistant',
      content: 'Progress update.',
      tool_calls: [toolCall],
      reasoning_opaque: 'opaque-sig',
    } as OpenAIChatCompletionsAssistantMessageEx,
    { role: 'tool', tool_call_id: 'call_1', content: '{"status":"running"}' },
  ]);

  await runInterceptors(ctx, stubRequest, COPILOT_OPENAI_CHAT_COMPLETIONS_BOUNDARY, okEvents);

  const messages = ctx.payload.messages as CopilotCacheableMessage[];
  expect(messages).toHaveLength(4);
  expect(messages[1]).toEqual({
    role: 'assistant',
    content: 'Progress update.',
    copilot_cache_control: { type: 'ephemeral' },
  });
  expect(messages[2]).toEqual({
    role: 'assistant',
    content: null,
    tool_calls: [toolCall],
    reasoning_opaque: 'opaque-sig',
  });
  expect(ctx.headers.get('x-initiator')).toBe('agent');
});
