import { describe, expect, test } from 'vitest';

import {
  applyAnthropicForceBreakPrefixCache,
  applyAnthropicMergeConsecutiveSameRole,
  applyAnthropicMinMaxTokens,
} from '../../../../../src/pipelines/chat/anthropic-messages/lib/shape.ts';
import {
  applyGeminiGenerateContentForceBreakPrefixCache,
  applyGeminiGenerateContentMergeConsecutiveSameRole,
  applyGeminiGenerateContentMinMaxTokens,
  applyGeminiGenerateContentMissingThoughtSignature,
} from '../../../../../src/pipelines/chat/gemini-generate-content/lib/shape.ts';
import {
  applyOpenAIChatForceBreakPrefixCache,
  applyOpenAIChatMergeConsecutiveSameRole,
  applyOpenAIChatMinMaxTokens,
  applyOpenAIChatToolResultMedia,
} from '../../../../../src/pipelines/chat/openai-chat-completions/lib/shape.ts';
import { normalizeOpenAIChatUsageObject } from '../../../../../src/pipelines/chat/openai-chat-completions/lib/usage.ts';
import {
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
import {
  SKIP_THOUGHT_SIGNATURE_VALIDATOR,
  type GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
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

    expect(applyOpenAIResponsesMinMaxTokens({ input: [], max_output_tokens: 1024 }, opts).max_output_tokens).toBe(4096);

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

  test('applyOpenAIChatToolResultMedia hoists non-text tool parts after a contiguous tool run, preserves malformed arrays, or keeps them inline', () => {
    const payload: OpenAIChatCompletionsPayloadEx = {
      messages: [
        { role: 'user', content: 'see tool images' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'snap', arguments: '{}' } },
            { id: 'call_2', type: 'function', function: { name: 'pdf', arguments: '{}' } },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: [
            { type: 'text', text: 'ok' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_2',
          content: [
            { type: 'file', file: { filename: 'report.pdf', file_data: 'data:application/pdf;base64,AA==' } },
          ],
        },
        { role: 'user', content: 'next question' },
      ],
    };

    const hoisted = applyOpenAIChatToolResultMedia(payload, stubUpstreamOptions({ openaiChatCompletionsToolResultMedia: 'hoist-to-user' }));
    expect(hoisted.messages).toHaveLength(6);
    expect(hoisted.messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'ok' });
    expect(hoisted.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_2',
      content: 'File output is attached in the following user message.',
    });
    expect(hoisted.messages[4]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Image output from tool call call_1:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        { type: 'text', text: 'File output from tool call call_2:' },
        { type: 'file', file: { filename: 'report.pdf', file_data: 'data:application/pdf;base64,AA==' } },
      ],
    });
    expect(hoisted.messages[5]).toEqual({ role: 'user', content: 'next question' });

    const inlined = applyOpenAIChatToolResultMedia(payload, stubUpstreamOptions({ openaiChatCompletionsToolResultMedia: 'inline' }));
    expect(inlined).toBe(payload);

    const malformed = {
      messages: [{ role: 'tool', tool_call_id: 'call_bad', content: [null] }],
    } as unknown as OpenAIChatCompletionsPayloadEx;
    expect(applyOpenAIChatToolResultMedia(malformed, stubUpstreamOptions({ openaiChatCompletionsToolResultMedia: 'hoist-to-user' }))).toBe(malformed);
  });

  test('applyGeminiGenerateContentMissingThoughtSignature attaches skip sentinel to unsigned native model tool calls and passes malformed payloads through', () => {
    const payload: GeminiGenerateContentPayload = {
      contents: [
        { role: 'user', parts: [{ text: 'run' }] },
        {
          role: 'model',
          parts: [
            { text: 'thinking summary', thoughtSignature: 'text_sig_not_on_call' },
            { functionCall: { name: 'first', args: {} } },
            { functionCall: { name: 'second', args: {} } },
          ],
        },
        {
          role: 'model',
          parts: [
            { functionCall: { name: 'already_signed', args: {} }, thoughtSignature: 'real_sig' },
          ],
        },
      ],
    };

    const sentinel = applyGeminiGenerateContentMissingThoughtSignature(
      payload,
      stubUpstreamOptions({ geminiGenerateContentMissingThoughtSignature: 'skip-sentinel' }),
    );
    expect(sentinel.contents[1]!.parts).toEqual([
      { text: 'thinking summary', thoughtSignature: 'text_sig_not_on_call' },
      { functionCall: { name: 'first', args: {} }, thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR },
      { functionCall: { name: 'second', args: {} } },
    ]);
    expect(sentinel.contents[2]!.parts).toEqual([
      { functionCall: { name: 'already_signed', args: {} }, thoughtSignature: 'real_sig' },
    ]);

    const omitted = applyGeminiGenerateContentMissingThoughtSignature(
      payload,
      stubUpstreamOptions({ geminiGenerateContentMissingThoughtSignature: 'omit' }),
    );
    expect(omitted).toBe(payload);

    const malformed = { contents: null } as unknown as GeminiGenerateContentPayload;
    expect(applyGeminiGenerateContentMissingThoughtSignature(
      malformed,
      stubUpstreamOptions({ geminiGenerateContentMissingThoughtSignature: 'skip-sentinel' }),
    )).toBe(malformed);
  });
});
