import { describe, expect, test } from 'vitest';

import {
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaOpenAIChatCompletions,
  type TranslateOptions,
} from '../../../src/index.ts';
import { createTestSidecarCodec } from '../../round-trip/sidecar-codec.ts';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import {
  createOpenAIChatCompletionsEventAccumulator,
  type OpenAIChatCompletionsAssistantOutputMessageEx,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';

const codec = createTestSidecarCodec();

const asStream = async function* <T>(frames: readonly ProtocolFrame<T>[]): AsyncGenerator<ProtocolFrame<T>> {
  for (const frame of frames) yield frame;
};

const collectMessage = async (
  frames: AsyncIterable<ProtocolFrame<OpenAIChatCompletionsStreamEventEx>>,
): Promise<OpenAIChatCompletionsAssistantOutputMessageEx> => {
  const acc = createOpenAIChatCompletionsEventAccumulator();
  for await (const frame of frames) {
    if (frame.type === 'event') acc.accept(frame.event);
  }
  return acc.result().choices[0]!.message;
};

const anthropicThinkingStream = (): ProtocolFrame<AnthropicMessagesStreamEventEx>[] => [
  eventFrame({
    type: 'message_start',
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      stop_details: null,
      container: null,
      usage: {
        input_tokens: 10,
        output_tokens: 0,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        cache_creation: null,
        inference_geo: null,
        server_tool_use: null,
        service_tier: null,
        output_tokens_details: null,
      },
    },
  }),
  eventFrame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
  eventFrame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'deliberate' } }),
  eventFrame({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_anthropic_1' } }),
  eventFrame({ type: 'content_block_stop', index: 0 }),
  eventFrame({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: null } }),
  eventFrame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } }),
  eventFrame({ type: 'content_block_stop', index: 1 }),
  eventFrame({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null, stop_details: null, container: null },
    usage: {
      output_tokens: 5,
      input_tokens: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      server_tool_use: null,
      output_tokens_details: null,
    },
  }),
  eventFrame({ type: 'message_stop' }),
  doneFrame(),
];

const chatCompletionsReasoningContentStream = (): ProtocolFrame<OpenAIChatCompletionsStreamEventEx>[] => [
  eventFrame({
    id: 'chatcmpl_up',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'deepseek-reasoner',
    choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'step 1 ' }, finish_reason: null }],
  }),
  eventFrame({
    id: 'chatcmpl_up',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'deepseek-reasoner',
    choices: [{ index: 0, delta: { reasoning_content: 'step 2', content: 'done' }, finish_reason: 'stop' }],
  }),
  doneFrame(),
];

describe('OpenAI Chat Completions client reasoning and sidecar options', () => {
  test('emits configured reasoning text field and round-trips sidecars across reasoning_details, reasoning_opaque, and thinking_blocks', async () => {
    const turn1Request: OpenAIChatCompletionsPayloadEx = {
      stream: true,
      messages: [{ role: 'user', content: 'solve' }],
    };

    const cases: Array<{
      readonly reasoningField: NonNullable<TranslateOptions['openaiChatCompletionsReasoningTextField']>;
      readonly sidecar: Exclude<NonNullable<TranslateOptions['openaiChatCompletionsRoundTripSidecar']>, 'off'>;
    }> = [
      { reasoningField: 'reasoning_content', sidecar: 'reasoning_details' },
      { reasoningField: 'reasoning_text', sidecar: 'reasoning_opaque' },
      { reasoningField: 'reasoning_content', sidecar: 'thinking_blocks' },
    ];

    for (const { reasoningField, sidecar } of cases) {
      const options: TranslateOptions = {
        sidecarCodec: codec,
        openaiChatCompletionsReasoningTextField: reasoningField,
        openaiChatCompletionsRoundTripSidecar: sidecar,
      };
      const trip1 = await routeOpenAIChatCompletionsViaAnthropicMessages(turn1Request, options);
      expect(trip1.type).toBe('trip');
      if (trip1.type !== 'trip') continue;

      const assistantMsg = await collectMessage(trip1.events(asStream(anthropicThinkingStream())));
      expect(assistantMsg.content).toBe('answer');
      expect(assistantMsg[reasoningField]).toBe('deliberate');
      if (sidecar === 'reasoning_details') {
        expect(assistantMsg.reasoning_details).toEqual([
          { type: 'reasoning.summary', summary: 'deliberate', format: 'unknown', index: 0 },
          expect.objectContaining({ type: 'reasoning.encrypted', format: 'unknown', index: 1 }),
        ]);
        expect(assistantMsg.reasoning_opaque).toBeUndefined();
        expect(assistantMsg.thinking_blocks).toBeUndefined();
      } else if (sidecar === 'reasoning_opaque') {
        expect(typeof assistantMsg.reasoning_opaque).toBe('string');
        expect(assistantMsg.reasoning_details).toBeUndefined();
        expect(assistantMsg.thinking_blocks).toBeUndefined();
      } else {
        expect(Array.isArray(assistantMsg.thinking_blocks)).toBe(true);
        expect(assistantMsg.reasoning_details).toBeUndefined();
        expect(assistantMsg.reasoning_opaque).toBeUndefined();
      }

      const turn2Request: OpenAIChatCompletionsPayloadEx = {
        stream: true,
        messages: [
          { role: 'user', content: 'solve' },
          assistantMsg,
          { role: 'user', content: 'verify' },
        ],
      };
      const trip2 = await routeOpenAIChatCompletionsViaAnthropicMessages(turn2Request, options);
      expect(trip2.type).toBe('trip');
      if (trip2.type !== 'trip') continue;
      const restoredAssistant = trip2.target.messages.find(m => m.role === 'assistant');
      expect(restoredAssistant?.content).toEqual([
        { type: 'thinking', thinking: 'deliberate', signature: 'sig_anthropic_1' },
        { type: 'text', text: 'answer', citations: null },
      ]);
    }
  });

  test('roundTripSidecar: off emits reasoning text without reasoning_details, reasoning_opaque, or thinking_blocks', async () => {
    const trip = await routeOpenAIChatCompletionsViaAnthropicMessages(
      { stream: true, messages: [{ role: 'user', content: 'solve' }] },
      {
        sidecarCodec: codec,
        openaiChatCompletionsReasoningTextField: 'reasoning',
        openaiChatCompletionsRoundTripSidecar: 'off',
      },
    );
    expect(trip.type).toBe('trip');
    if (trip.type !== 'trip') return;

    const assistantMsg = await collectMessage(trip.events(asStream(anthropicThinkingStream())));
    expect(assistantMsg.reasoning).toBe('deliberate');
    expect(assistantMsg.reasoning_text).toBeUndefined();
    expect(assistantMsg.reasoning_details).toBeUndefined();
    expect(assistantMsg.reasoning_opaque).toBeUndefined();
    expect(assistantMsg.thinking_blocks).toBeUndefined();
  });

  test('routeOpenAIChatCompletionsViaOpenAIChatCompletions normalizes upstream reasoning_content and restores it on follow-up turns', async () => {
    const options: TranslateOptions = {
      sidecarCodec: codec,
      openaiChatCompletionsReasoningTextField: 'reasoning_text',
      openaiChatCompletionsRoundTripSidecar: 'reasoning_opaque',
    };
    const trip1 = await routeOpenAIChatCompletionsViaOpenAIChatCompletions(
      { stream: true, messages: [{ role: 'user', content: 'hi' }] },
      options,
    );
    expect(trip1.type).toBe('trip');
    if (trip1.type !== 'trip') return;

    const assistantMsg = await collectMessage(trip1.events(asStream(chatCompletionsReasoningContentStream())));
    expect(assistantMsg.reasoning_text).toBe('step 1 step 2');
    expect(assistantMsg.reasoning_content).toBeUndefined();
    expect(typeof assistantMsg.reasoning_opaque).toBe('string');

    const trip2 = await routeOpenAIChatCompletionsViaOpenAIChatCompletions(
      {
        stream: true,
        messages: [
          { role: 'user', content: 'hi' },
          assistantMsg,
          { role: 'user', content: 'next' },
        ],
      },
      options,
    );
    expect(trip2.type).toBe('trip');
    if (trip2.type !== 'trip') return;
    const restoredAssistant = trip2.target.messages.find(m => m.role === 'assistant');
    expect(restoredAssistant).toMatchObject({
      role: 'assistant',
      content: 'done',
      reasoning_content: 'step 1 step 2',
    });
  });
});
