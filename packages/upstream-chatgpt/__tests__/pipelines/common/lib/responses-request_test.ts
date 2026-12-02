import { describe, expect, test } from 'vitest';

import {
  injectDefaultInstructions,
  shapeChatGPTResponsesPayload,
  stripUnsupportedFields,
} from '../../../../src/pipelines/common/lib/responses-request.ts';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { stubUpstreamModel } from '@floway-dev/test-utils';

const standardModel = stubUpstreamModel({ endpoints: { openaiResponses: {} }, upstreamData: { useResponsesLite: false } });
const liteModel = stubUpstreamModel({ endpoints: { openaiResponses: {} }, upstreamData: { useResponsesLite: true } });

describe('ChatGPT Responses request shaping', () => {
  test('injects default instructions when absent for standard models', () => {
    const payload: CanonicalOpenAIResponsesPayload = {
      model: 'gpt-test',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    };

    const shaped = injectDefaultInstructions(payload, standardModel);
    expect(shaped.instructions).toBe("You're a helpful assistant.");
    expect(payload.instructions).toBeUndefined();
  });

  test('preserves absent Lite instructions and the caller input', () => {
    const input: CanonicalOpenAIResponsesPayload['input'] = [
      { type: 'additional_tools', role: 'developer', tools: [] },
      {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'Caller base instructions' }],
        internal_chat_message_metadata_passthrough: { content_item_kinds: ['model.base_instructions'] },
      },
    ];
    const payload: CanonicalOpenAIResponsesPayload = { model: 'gpt-test', input };

    const shaped = injectDefaultInstructions(payload, liteModel);
    expect(shaped.instructions).toBeUndefined();
    expect(shaped.input).toEqual(input);
  });

  test('drops every field Codex rejects with Unsupported parameter', () => {
    const payload = {
      model: 'gpt-test',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      max_output_tokens: 1024,
      temperature: 0.7,
      top_p: 0.9,
      frequency_penalty: 0.1,
      presence_penalty: 0.2,
      user: 'caller-id',
      metadata: { trace_id: 'abc' },
      prompt_cache_retention: '24h',
      safety_identifier: 'caller-supplied',
      stream_options: { include_usage: true },
    } as unknown as CanonicalOpenAIResponsesPayload;

    const shaped = stripUnsupportedFields(payload);
    for (const field of [
      'max_output_tokens',
      'temperature',
      'top_p',
      'frequency_penalty',
      'presence_penalty',
      'user',
      'metadata',
      'prompt_cache_retention',
      'safety_identifier',
      'stream_options',
    ]) {
      expect(field in shaped).toBe(false);
    }
    expect('temperature' in payload).toBe(true);
  });

  test('shapeChatGPTResponsesPayload combines default instructions and field stripping without mutating caller input', () => {
    const payload = {
      model: 'gpt-test',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      temperature: 0.5,
      max_output_tokens: 512,
    } as unknown as CanonicalOpenAIResponsesPayload;

    const shaped = shapeChatGPTResponsesPayload(payload, standardModel);
    expect(shaped.instructions).toBe("You're a helpful assistant.");
    expect('temperature' in shaped).toBe(false);
    expect('max_output_tokens' in shaped).toBe(false);
    expect('temperature' in payload).toBe(true);
  });
});
