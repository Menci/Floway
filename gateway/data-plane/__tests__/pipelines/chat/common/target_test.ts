import { describe, expect, it } from 'vitest';

import { anthropicMessagesCountTokensTargetPicker } from '../../../../src/pipelines/chat/anthropic-messages/count-tokens/stages/route-target.ts';
import { anthropicMessagesGenerateTargetPicker } from '../../../../src/pipelines/chat/anthropic-messages/lib/shape.ts';
import { geminiGenerateContentCountTokensTargetPicker } from '../../../../src/pipelines/chat/gemini-generate-content/count-tokens/stages/route-target.ts';
import { geminiGenerateContentTargetPicker } from '../../../../src/pipelines/chat/gemini-generate-content/lib/shape.ts';
import { openaiChatCompletionsTargetPicker } from '../../../../src/pipelines/chat/openai-chat-completions/lib/shape.ts';
import { openaiResponsesInputTokensTargetPicker } from '../../../../src/pipelines/chat/openai-responses/input-tokens/stages/route-target.ts';
import { openaiResponsesTargetPicker } from '../../../../src/pipelines/chat/openai-responses/lib/shape.ts';
import { makeTestUpstreamModel } from '../../common/test-fixtures.ts';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

describe('per-protocol target routing overrides', () => {
  it('honors configured non-native target overrides across all four chat pickers', () => {
    const chatModel = makeTestUpstreamModel({
      endpoints: { anthropicMessages: {}, openaiResponses: {}, geminiGenerateContent: {} },
      options: stubUpstreamOptions({ openaiChatCompletionsTargetProtocol: 'geminiGenerateContent' }),
    });
    expect(openaiChatCompletionsTargetPicker.pick(chatModel)).toBe('geminiGenerateContent');

    const responsesModel = makeTestUpstreamModel({
      endpoints: { anthropicMessages: {}, openaiChatCompletions: {}, geminiGenerateContent: {} },
      options: stubUpstreamOptions({ openaiResponsesTargetProtocol: 'openaiChatCompletions' }),
    });
    expect(openaiResponsesTargetPicker.pick(responsesModel)).toBe('openaiChatCompletions');

    const anthropicModel = makeTestUpstreamModel({
      endpoints: { openaiResponses: {}, openaiChatCompletions: {}, geminiGenerateContent: {} },
      options: stubUpstreamOptions({ anthropicMessagesTargetProtocol: 'openaiChatCompletions' }),
    });
    expect(anthropicMessagesGenerateTargetPicker.pick(anthropicModel)).toBe('openaiChatCompletions');

    const geminiModel = makeTestUpstreamModel({
      endpoints: { openaiChatCompletions: {}, anthropicMessages: {}, openaiResponses: {} },
      options: stubUpstreamOptions({ geminiGenerateContentTargetProtocol: 'openaiResponses' }),
    });
    expect(geminiGenerateContentTargetPicker.pick(geminiModel, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }))
      .toBe('openaiResponses');
  });

  it('always routes natively when the incoming protocol is enabled on the model', () => {
    const nativeChat = makeTestUpstreamModel({
      endpoints: { openaiChatCompletions: {}, geminiGenerateContent: {} },
      options: stubUpstreamOptions({ openaiChatCompletionsTargetProtocol: 'geminiGenerateContent' }),
    });
    expect(openaiChatCompletionsTargetPicker.pick(nativeChat)).toBe('openaiChatCompletions');

    const nativeAnthropic = makeTestUpstreamModel({
      endpoints: { anthropicMessages: {}, openaiChatCompletions: {} },
      options: stubUpstreamOptions({ anthropicMessagesTargetProtocol: 'openaiChatCompletions' }),
    });
    expect(anthropicMessagesGenerateTargetPicker.pick(nativeAnthropic)).toBe('anthropicMessages');
  });

  it('falls back to the default preference order when the overridden target endpoint is unavailable', () => {
    const fallbackModel = makeTestUpstreamModel({
      endpoints: { anthropicMessages: {}, openaiResponses: {} },
      options: stubUpstreamOptions({ openaiChatCompletionsTargetProtocol: 'geminiGenerateContent' }),
    });
    expect(openaiChatCompletionsTargetPicker.pick(fallbackModel)).toBe('anthropicMessages');
  });

  it('honors configured targets in count-tokens pickers when supported and falls back otherwise', () => {
    const anthropicViaGemini = makeTestUpstreamModel({
      endpoints: { openaiResponses: {}, geminiGenerateContent: {} },
      options: stubUpstreamOptions({ anthropicMessagesTargetProtocol: 'geminiGenerateContent' }),
    });
    expect(anthropicMessagesCountTokensTargetPicker.pick('custom', anthropicViaGemini)).toBe('geminiGenerateContent');

    const anthropicViaChatFallback = makeTestUpstreamModel({
      endpoints: { openaiChatCompletions: {}, openaiResponses: {}, geminiGenerateContent: {} },
      options: stubUpstreamOptions({ anthropicMessagesTargetProtocol: 'openaiChatCompletions' }),
    });
    expect(anthropicMessagesCountTokensTargetPicker.pick('custom', anthropicViaChatFallback)).toBe('openaiResponses');

    const responsesViaGemini = makeTestUpstreamModel({
      endpoints: { anthropicMessages: {}, geminiGenerateContent: {} },
      options: stubUpstreamOptions({ openaiResponsesTargetProtocol: 'geminiGenerateContent' }),
    });
    expect(openaiResponsesInputTokensTargetPicker.pick('custom', responsesViaGemini)).toBe('geminiGenerateContent');

    const geminiViaResponses = makeTestUpstreamModel({
      endpoints: { anthropicMessages: {}, openaiResponses: {} },
      options: stubUpstreamOptions({ geminiGenerateContentTargetProtocol: 'openaiResponses' }),
    });
    expect(geminiGenerateContentCountTokensTargetPicker.pick('custom', geminiViaResponses)).toBe('openaiResponses');
  });
});
