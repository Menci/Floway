import { expect, test } from 'vitest';

import { createOpenAIChatCompletionsSidecarDetails } from '../src/protocols/openai-chat-completions/as-source/round-trip.ts';
import { createTestSidecarCodec } from './round-trip/sidecar-codec.ts';
import type { OpenAIChatCompletionsAssistantMessageEx } from '@floway-dev/protocols/openai-chat-completions';
import * as translate from '@floway-dev/translate';

const options = { sidecarCodec: createTestSidecarCodec() };
const messages = {
  stream: true, max_tokens: 32,
  messages: [{
    role: 'user' as const,
    content: [{
      type: 'document' as const,
      source: {
        type: 'content' as const,
        content: [{ type: 'unknown' } as never],
      },
    }],
  }],
};
const chat = {
  stream: true,
  messages: [{ role: 'user' as const, content: [{ type: 'input_audio' as const, input_audio: { format: 'wav' as const, data: 'AAAA' } }] }],
};
const chatInvalidFile = {
  stream: true,
  messages: [{ role: 'user' as const, content: [{ type: 'file' as const, file: {} }] }],
};
const chatFileId = {
  stream: true,
  messages: [{ role: 'user' as const, content: [{ type: 'file' as const, file: { file_id: 'file_123' } }] }],
};
const responses = { stream: true, input: [{ type: 'item_reference' as const, id: 'opaque' }] };
const gemini = {
  contents: [{ role: 'user' as const, parts: [{ fileData: { mimeType: 'application/pdf', fileUri: 'https://example.com/a.pdf' } }] }],
};

const routes = [
  () => translate.routeAnthropicMessagesViaOpenAIChatCompletions(messages, options),
  () => translate.routeAnthropicMessagesViaOpenAIResponses(messages, options),
  () => translate.routeAnthropicMessagesViaGeminiGenerateContent(messages, options),
  () => translate.routeOpenAIChatCompletionsViaAnthropicMessages(chat, options),
  () => translate.routeOpenAIChatCompletionsViaOpenAIResponses(chatInvalidFile, options),
  () => translate.routeOpenAIChatCompletionsViaGeminiGenerateContent(chatFileId, options),
  () => translate.routeOpenAIResponsesViaAnthropicMessages(responses, options),
  () => translate.routeOpenAIResponsesViaOpenAIChatCompletions(responses, options),
  () => translate.routeOpenAIResponsesViaGeminiGenerateContent(responses, options),
  () => translate.routeGeminiGenerateContentViaAnthropicMessages(gemini, options),
  () => translate.routeGeminiGenerateContentViaOpenAIChatCompletions(gemini, options),
  () => translate.routeGeminiGenerateContentViaOpenAIResponses(gemini, options),
];

test('cross-protocol routing rejects untranslatable audio references instead of silently losing them', async () => {
  const fileIdContent = [{ type: 'input_audio' as const, file_id: 'audio-file' }];
  const inlineContent = [{ type: 'input_audio' as const, audio_url: 'data:audio/wav;base64,QQ==' }];
  const cases = (content: typeof fileIdContent | typeof inlineContent) => [
    [{ type: 'message' as const, role: 'user' as const, content }],
    [
      { type: 'function_call' as const, call_id: 'call', name: 'get_audio', arguments: '{}' },
      { type: 'function_call_output' as const, call_id: 'call', output: content },
    ],
  ];
  for (const input of cases(fileIdContent)) {
    for (const [route, pattern] of [
      [translate.routeOpenAIResponsesViaAnthropicMessages, /audio/i],
      [translate.routeOpenAIResponsesViaGeminiGenerateContent, /file id/i],
      [translate.routeOpenAIResponsesViaOpenAIChatCompletions, /file_id.*audio/i],
    ] as const) {
      const result = await route({ stream: true, input }, options);
      expect(result).toMatchObject({ type: 'input-error' });
      if (result.type === 'input-error') expect(result.message).toMatch(pattern);
    }
  }
  for (const input of cases(inlineContent)) {
    const result = await translate.routeOpenAIResponsesViaAnthropicMessages({ stream: true, input }, options);
    expect(result).toMatchObject({ type: 'input-error' });
    if (result.type === 'input-error') expect(result.message).toMatch(/audio/i);
  }
  for (const malformed of [
    { type: 'input_audio' as const },
    { type: 'input_audio' as const, audio_url: 'data:audio/wav;base64,QQ==', file_id: 'audio-file' },
  ]) {
    const result = await translate.routeOpenAIResponsesViaGeminiGenerateContent({
      stream: true,
      input: [{ type: 'message', role: 'user', content: [malformed as never] }],
    }, options);
    expect(result).toMatchObject({ type: 'input-error' });
    if (result.type === 'input-error') expect(result.message).toMatch(/input_audio/);
  }
});

test.each(routes.map((run, index) => ({ index, run })))('route $index returns an ordinary input error object', async ({ run }) => {
  const result = await run();
  expect(result.type).toBe('input-error');
  expect(result).not.toBeInstanceOf(Error);
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  if (result.type !== 'input-error') throw new Error('Expected an input failure');
  expect(result.message.length).toBeGreaterThan(0);
});

test('an unexpected codec failure retains its original error and cause', async () => {
  const cause = new Error('codec cause');
  const failure = new Error('codec failure', { cause });
  const codec = { ...createTestSidecarCodec(), decode: async (): Promise<unknown> => { throw failure; } };
  const turn: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant', content: 'history', reasoning_details: createOpenAIChatCompletionsSidecarDetails('sidecar'),
  };
  await expect(translate.routeOpenAIChatCompletionsViaAnthropicMessages({ stream: true, messages: [turn] }, { sidecarCodec: codec })).rejects.toBe(failure);
});

test('a target that cannot express document image transformations returns an input error', async () => {
  const result = await translate.routeAnthropicMessagesViaOpenAIChatCompletions({
    max_tokens: 32, stream: true, messages: [{
      role: 'user', content: [{
        type: 'document',
        source: {
          type: 'content', content: [{
            type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
            transformations: { oversized_image: 'downsize' },
          }],
        },
      }],
    }],
  }, options);
  expect(result).toMatchObject({ type: 'input-error' });
  expect(result).not.toBeInstanceOf(Error);
});
