import { describe, expect, test } from 'vitest';

import {
  applyAnthropicAssistantPrefill,
  applyAnthropicForceBreakPrefixCache,
  applyAnthropicMergeConsecutiveSameRole,
  applyAnthropicMinMaxTokens,
} from '../../../../../src/pipelines/chat/anthropic-messages/lib/shape.ts';
import {
  applyGeminiGenerateContentAssistantPrefill,
  applyGeminiGenerateContentForceBreakPrefixCache,
  applyGeminiGenerateContentMergeConsecutiveSameRole,
  applyGeminiGenerateContentMinMaxTokens,
} from '../../../../../src/pipelines/chat/gemini-generate-content/lib/shape.ts';
import {
  applyOpenAIChatAssistantPrefill,
  applyOpenAIChatForceBreakPrefixCache,
  applyOpenAIChatMergeConsecutiveSameRole,
  applyOpenAIChatMinMaxTokens,
  applyOpenAIChatToolResultMedia,
} from '../../../../../src/pipelines/chat/openai-chat-completions/lib/shape.ts';
import { normalizeOpenAIChatUsageObject } from '../../../../../src/pipelines/chat/openai-chat-completions/lib/usage.ts';
import {
  applyOpenAIResponsesAssistantPrefill,
  applyOpenAIResponsesForceBreakPrefixCache,
  applyOpenAIResponsesMergeConsecutiveSameRole,
  applyOpenAIResponsesMinMaxTokens,
} from '../../../../../src/pipelines/chat/openai-responses/lib/shape.ts';
import { rewriteOpenAIResponsesInboundUsageEvent } from '../../../../../src/pipelines/chat/openai-responses/lib/usage.ts';
import {
  createLazyText,
  isLazyText,
  type TextValue,
} from '@floway-dev/json-shared';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
  type SidecarCodec,
} from '@floway-dev/translate';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const makeLazyText = (key: string, prefix = ''): TextValue =>
  createLazyText([
    ...(prefix ? [{ kind: 'inline' as const, text: prefix }] : []),
    {
      kind: 'blob',
      blob: {
        fileKey: key,
        encoding: 'utf8',
        rawByteLength: 8,
        textByteLength: 8,
        jsonEscapedByteLength: 8,
      },
    },
  ]);

const CACHE_BUST_RE = /^\[cache-bust:[0-9a-f-]{36}\]/;

const testSidecarCodec: SidecarCodec = {
  encode: async payload => JSON.stringify(payload),
  decode: async encoded => JSON.parse(encoded) as unknown,
};

describe('common chat shaping across all four chat protocols', () => {
  test('forceBreakPrefixCache prepends unique cache-bust markers while preserving LazyText', () => {
    const opts = stubUpstreamOptions({ forceBreakPrefixCache: true });

    const lazySys = makeLazyText('sys-1', 'system prompt');
    const chatPayload: OpenAIChatCompletionsPayloadEx<TextValue> = {
      messages: [{ role: 'system', content: lazySys }, { role: 'user', content: 'hi' }],
    };
    const chatOut1 = applyOpenAIChatForceBreakPrefixCache(chatPayload, opts);
    const chatOut2 = applyOpenAIChatForceBreakPrefixCache(chatPayload, opts);
    expect(isLazyText(chatOut1.messages[0]!.content)).toBe(true);
    const chatFirstChunk1 = (chatOut1.messages[0]!.content as Exclude<TextValue, string>).chunks[0];
    const chatFirstChunk2 = (chatOut2.messages[0]!.content as Exclude<TextValue, string>).chunks[0];
    expect(chatFirstChunk1?.kind === 'inline' && CACHE_BUST_RE.test(chatFirstChunk1.text)).toBe(true);
    expect(chatFirstChunk2?.kind === 'inline' && chatFirstChunk1?.kind === 'inline' && chatFirstChunk1.text !== chatFirstChunk2.text).toBe(true);

    // Chat without a leading system message prepends a new system message.
    const chatNoSys = applyOpenAIChatForceBreakPrefixCache({ messages: [{ role: 'user', content: 'hi' }] }, opts);
    expect(chatNoSys.messages).toHaveLength(2);
    expect(chatNoSys.messages[0]!.role).toBe('system');
    expect(CACHE_BUST_RE.test(String(chatNoSys.messages[0]!.content))).toBe(true);

    // OpenAI Responses
    const respOut = applyOpenAIResponsesForceBreakPrefixCache(
      { instructions: 'base instructions', input: [{ type: 'message', role: 'user', content: 'hi' }] },
      opts,
    );
    expect(CACHE_BUST_RE.test(String(respOut.instructions))).toBe(true);
    expect(String(respOut.instructions)).toContain('\nbase instructions');

    // Anthropic Messages (string and block array)
    const anthStrOut = applyAnthropicForceBreakPrefixCache(
      { max_tokens: 100, system: 'sys', messages: [{ role: 'user', content: 'hi' }] },
      opts,
    );
    expect(CACHE_BUST_RE.test(String(anthStrOut.system))).toBe(true);
    const anthArrOut = applyAnthropicForceBreakPrefixCache(
      { max_tokens: 100, system: [{ type: 'text', text: 'sys' }], messages: [{ role: 'user', content: 'hi' }] },
      opts,
    );
    expect(Array.isArray(anthArrOut.system) && anthArrOut.system.length === 2).toBe(true);
    expect(Array.isArray(anthArrOut.system) && CACHE_BUST_RE.test(String(anthArrOut.system[0]!.text))).toBe(true);

    // Gemini GenerateContent
    const gemOut = applyGeminiGenerateContentForceBreakPrefixCache(
      { systemInstruction: { parts: [{ text: 'sys' }] }, contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      opts,
    );
    expect(gemOut.systemInstruction?.parts).toHaveLength(2);
    expect(CACHE_BUST_RE.test(String(gemOut.systemInstruction!.parts![0]!.text))).toBe(true);
  });

  test('assistantPrefill strips or converts trailing non-tool-call assistant messages across all four targets', () => {
    const stripOpts = stubUpstreamOptions({ assistantPrefill: 'strip' });
    const convertOpts = stubUpstreamOptions({ assistantPrefill: 'convert-to-user' });

    // OpenAI Chat Completions
    const chatBase: OpenAIChatCompletionsPayloadEx = {
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'prefill', reasoning_content: 'secret' },
      ],
    };
    expect(applyOpenAIChatAssistantPrefill(chatBase, stripOpts).messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(applyOpenAIChatAssistantPrefill(chatBase, convertOpts).messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'user', content: 'prefill' },
    ]);
    // Trailing assistant with tool_calls is untouched.
    const chatWithToolCall: OpenAIChatCompletionsPayloadEx = {
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      ],
    };
    expect(applyOpenAIChatAssistantPrefill(chatWithToolCall, stripOpts)).toBe(chatWithToolCall);

    // OpenAI Responses converts output_text -> input_text on user conversion.
    const respBase: CanonicalOpenAIResponsesPayload = {
      input: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'prefill' }] },
      ],
    };
    expect(applyOpenAIResponsesAssistantPrefill(respBase, stripOpts).input).toHaveLength(1);
    expect(applyOpenAIResponsesAssistantPrefill(respBase, convertOpts).input[1]).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'prefill' }],
    });

    // Anthropic Messages strips thinking blocks when converting assistant prefill to user, and preserves tool_use.
    const anthBase: AnthropicMessagesPayload = {
      max_tokens: 100,
      messages: [
        { role: 'user', content: 'hello' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 'sig' },
            { type: 'text', text: 'prefill' },
          ],
        },
      ],
    };
    expect(applyAnthropicAssistantPrefill(anthBase, stripOpts).messages).toHaveLength(1);
    expect(applyAnthropicAssistantPrefill(anthBase, convertOpts).messages[1]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'prefill' }],
    });
    const anthToolUse: AnthropicMessagesPayload = {
      max_tokens: 100,
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'f', input: {} }] },
      ],
    };
    expect(applyAnthropicAssistantPrefill(anthToolUse, stripOpts)).toBe(anthToolUse);

    // Gemini GenerateContent strips thought parts on user conversion and preserves functionCall.
    const gemBase: GeminiGenerateContentPayload = {
      contents: [
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ thought: true, text: 'thinking' }, { text: 'prefill' }] },
      ],
    };
    expect(applyGeminiGenerateContentAssistantPrefill(gemBase, stripOpts).contents).toHaveLength(1);
    expect(applyGeminiGenerateContentAssistantPrefill(gemBase, convertOpts).contents[1]).toEqual({
      role: 'user',
      parts: [{ text: 'prefill' }],
    });
    const gemCall: GeminiGenerateContentPayload = {
      contents: [
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ functionCall: { name: 'f', args: {} } }] },
      ],
    };
    expect(applyGeminiGenerateContentAssistantPrefill(gemCall, stripOpts)).toBe(gemCall);
  });

  test('mergeConsecutiveSameRole merges adjacent same-role messages safely across all four targets', () => {
    const opts = stubUpstreamOptions({ mergeConsecutiveSameRole: true });

    // OpenAI Chat Completions preserves LazyText and never merges tool messages.
    const lazyUser = makeLazyText('u-1', 'first');
    const chatMerged = applyOpenAIChatMergeConsecutiveSameRole<TextValue>({
      messages: [
        { role: 'user', content: lazyUser },
        { role: 'user', content: 'second' },
        { role: 'tool', tool_call_id: 'c1', content: 'r1' },
        { role: 'tool', tool_call_id: 'c2', content: 'r2' },
      ],
    }, opts);
    expect(chatMerged.messages).toHaveLength(3);
    expect(isLazyText(chatMerged.messages[0]!.content)).toBe(true);
    expect(chatMerged.messages[1]!.role).toBe('tool');
    expect(chatMerged.messages[2]!.role).toBe('tool');

    // OpenAI Responses merges adjacent same-role messages and stops at non-message items.
    const respMerged = applyOpenAIResponsesMergeConsecutiveSameRole({
      input: [
        { type: 'message', role: 'user', content: 'a' },
        { type: 'message', role: 'user', content: 'b' },
        { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        { type: 'message', role: 'user', content: 'c' },
      ],
    }, opts);
    expect(respMerged.input).toEqual([
      { type: 'message', role: 'user', content: 'a\n\nb' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
      { type: 'message', role: 'user', content: 'c' },
    ]);

    // Anthropic Messages merges user string + block array into one block array.
    const anthMerged = applyAnthropicMergeConsecutiveSameRole({
      max_tokens: 100,
      messages: [
        { role: 'user', content: 'first' },
        { role: 'user', content: [{ type: 'text', text: 'second' }] },
      ],
    }, opts);
    expect(anthMerged.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] },
    ]);

    // Gemini GenerateContent merges omitted-role ('user') and explicit 'user' parts.
    const gemMerged = applyGeminiGenerateContentMergeConsecutiveSameRole({
      contents: [
        { parts: [{ text: 'first' }] },
        { role: 'user', parts: [{ text: 'second' }] },
      ],
    }, opts);
    expect(gemMerged.contents).toEqual([
      { parts: [{ text: 'first' }, { text: 'second' }] },
    ]);
  });

  test('minMaxTokens raises lower explicit limits without inventing absent limits', () => {
    const opts = stubUpstreamOptions({ minMaxTokens: 4096 });

    expect(applyOpenAIChatMinMaxTokens({ messages: [], max_completion_tokens: 1024 }, opts).max_completion_tokens).toBe(4096);
    expect(applyOpenAIChatMinMaxTokens({ messages: [], max_tokens: 512 }, opts).max_tokens).toBe(4096);
    expect(applyOpenAIChatMinMaxTokens({ messages: [], max_completion_tokens: 8192 }, opts).max_completion_tokens).toBe(8192);
    expect(applyOpenAIChatMinMaxTokens({ messages: [] }, opts).max_completion_tokens).toBeUndefined();

    expect(applyOpenAIResponsesMinMaxTokens({ input: [], max_output_tokens: 1024 }, opts).max_output_tokens).toBe(4096);
    expect(applyOpenAIResponsesMinMaxTokens({ input: [] }, opts).max_output_tokens).toBeUndefined();

    expect(applyAnthropicMinMaxTokens({ messages: [], max_tokens: 1024 }, opts).max_tokens).toBe(4096);
    expect(applyAnthropicMinMaxTokens({ messages: [], max_tokens: 8192 }, opts).max_tokens).toBe(8192);

    expect(applyGeminiGenerateContentMinMaxTokens({ contents: [], generationConfig: { maxOutputTokens: 1024 } }, opts).generationConfig?.maxOutputTokens).toBe(4096);
    expect(applyGeminiGenerateContentMinMaxTokens({ contents: [] }, opts).generationConfig).toBeUndefined();
  });

  test('usageReasoningTokensAccounting normalizes OpenAI Chat Completions and Responses usage', () => {
    // Auto detects exclusive reasoning from total_tokens.
    expect(normalizeOpenAIChatUsageObject({
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 180,
      completion_tokens_details: { reasoning_tokens: 30 },
    }, { declaredExclusive: false, reasoningAccounting: 'auto', identity: 'up/m' })).toEqual({
      prompt_tokens: 100,
      completion_tokens: 80,
      total_tokens: 180,
      completion_tokens_details: { reasoning_tokens: 30 },
    });

    // Exclusive folds reasoning and bumps total_tokens when upstream omitted reasoning from total_tokens too.
    expect(normalizeOpenAIChatUsageObject({
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      completion_tokens_details: { reasoning_tokens: 30 },
    }, { declaredExclusive: false, reasoningAccounting: 'exclusive', identity: 'up/m' })).toEqual({
      prompt_tokens: 100,
      completion_tokens: 80,
      total_tokens: 180,
      completion_tokens_details: { reasoning_tokens: 30 },
    });

    // OpenAI Responses normalizer folds exclusive reasoning tokens on response.completed events.
    const normalizedEvent = rewriteOpenAIResponsesInboundUsageEvent({
      type: 'response.completed',
      sequence_number: 1,
      response: {
        id: 'resp_1',
        object: 'response',
        model: 'm',
        status: 'completed',
        output: [],
        error: null,
        incomplete_details: null,
        usage: {
          input_tokens: 100,
          output_tokens: 40,
          total_tokens: 200,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 60 },
        },
      },
    }, { declaredExclusive: false, reasoningAccounting: 'auto', identity: 'up/m' });
    expect('response' in normalizedEvent ? normalizedEvent.response.usage?.output_tokens : undefined).toBe(100);
  });

  test('budgetToEffortThresholds customizes Anthropic-to-OpenAI effort mapping', async () => {
    const request: AnthropicMessagesPayload = {
      max_tokens: 4096,
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 3000 },
      messages: [{ role: 'user', content: 'solve this' }],
    };

    const customThresholds = { lowMax: 4000, mediumMax: 12000, highMax: 24000 };
    const chatTrip = await routeAnthropicMessagesViaOpenAIChatCompletions(request, {
      sidecarCodec: testSidecarCodec,
      budgetToEffortThresholds: customThresholds,
    });
    expect(chatTrip.type).toBe('trip');
    if (chatTrip.type === 'trip') {
      expect(chatTrip.target.reasoning_effort).toBe('low');
    }

    const respTrip = await routeAnthropicMessagesViaOpenAIResponses(request, {
      sidecarCodec: testSidecarCodec,
      budgetToEffortThresholds: { lowMax: 500, mediumMax: 1000, highMax: 2000 },
    });
    expect(respTrip.type).toBe('trip');
    if (respTrip.type === 'trip') {
      expect(respTrip.target.reasoning?.effort).toBe('xhigh');
    }
  });

  test('applyOpenAIChatToolResultMedia hoists non-text tool parts to a trailing user message or keeps them inline', () => {
    const payload: OpenAIChatCompletionsPayloadEx = {
      messages: [
        { role: 'user', content: 'see tool image' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'snap', arguments: '{}' } }] },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: [
            { type: 'text', text: 'ok' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        },
      ],
    };

    const hoisted = applyOpenAIChatToolResultMedia(payload, stubUpstreamOptions({ openaiChatCompletionsToolResultMedia: 'hoist-to-user' }));
    expect(hoisted.messages).toHaveLength(4);
    expect(hoisted.messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'ok' });
    expect(hoisted.messages[3]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Image output from tool call call_1:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
      ],
    });

    const inlined = applyOpenAIChatToolResultMedia(payload, stubUpstreamOptions({ openaiChatCompletionsToolResultMedia: 'inline' }));
    expect(inlined).toBe(payload);
  });
});
