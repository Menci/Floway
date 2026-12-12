import { describe, expect, test } from 'vitest';

import {
  buildChatGPTOpenAIResponsesBody,
  buildChatGPTOpenAIResponsesCompactBody,
  injectChatGPTDefaultInstructions,
  stripChatGPTUnsupportedFields,
} from '../../../../../src/pipelines/chat/openai-responses/lib/payload.ts';
import type { ChatGPTRequestIdentity } from '../../../../../src/pipelines/common/lib/codex-request.ts';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

const identity: ChatGPTRequestIdentity = {
  installationId: 'dev-1',
  sessionId: 'sess-1',
  threadId: 'thread-1',
  clientRequestId: 'req-1',
  turnId: 'turn-1',
  windowId: 'thread-1:0',
};

describe('ChatGPT OpenAI Responses payload helpers', () => {
  test('injects default instructions on Standard models only when instructions is absent or empty', () => {
    const standard = injectChatGPTDefaultInstructions({
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    }, false);
    expect(standard.instructions).toBe("You're a helpful assistant.");

    const liteInput: CanonicalOpenAIResponsesPayload['input'] = [
      { type: 'additional_tools', role: 'developer', tools: [] },
      {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'Caller base instructions' }],
        internal_chat_message_metadata_passthrough: { content_item_kinds: ['model.base_instructions'] },
      },
    ];
    const lite = injectChatGPTDefaultInstructions({ input: liteInput }, true);
    expect(lite.instructions).toBeUndefined();
    expect(lite.input).toEqual(liteInput);
  });

  test('drops every field Codex rejects with Unsupported parameter', () => {
    const out = stripChatGPTUnsupportedFields({
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      instructions: 'Be brief.',
      max_output_tokens: 1024,
      temperature: 0.7,
      top_p: 0.9,
      frequency_penalty: 0.1,
      presence_penalty: 0.2,
      user: 'caller-id',
      metadata: { trace_id: 'abc' },
      prompt_cache_retention: '24h',
      safety_identifier: 'caller-supplied',
      stream_options: { include_obfuscation: true },
    });

    expect(out.instructions).toBe('Be brief.');
    for (const banned of [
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
      expect(banned in out).toBe(false);
    }
  });

  test('builds Responses wire body with canonical client_metadata and prompt_cache_key fallback', () => {
    const body = buildChatGPTOpenAIResponsesBody(
      { input: [{ type: 'message', role: 'user', content: 'hi' }] },
      'gpt-5.4',
      identity,
      '{"request_kind":"turn"}',
      { session_id: 'caller-spoof', custom_tag: 'keep-me' },
    );

    expect(body).toMatchObject({
      model: 'gpt-5.4',
      store: false,
      stream: true,
      prompt_cache_key: 'thread-1',
      client_metadata: {
        'x-codex-installation-id': 'dev-1',
        session_id: 'sess-1',
        thread_id: 'thread-1',
        'x-codex-window-id': 'thread-1:0',
        turn_id: 'turn-1',
        'x-codex-turn-metadata': '{"request_kind":"turn"}',
        custom_tag: 'keep-me',
      },
    });
  });

  test('builds Compact wire body preserving Codex private compact extension fields', () => {
    const tool = { type: 'function' as const, name: 'lookup', parameters: { type: 'object' } };
    const body = buildChatGPTOpenAIResponsesCompactBody(
      {
        input: [{ type: 'message', role: 'user', content: 'compact me' }],
        instructions: 'Keep concise',
        tools: [tool],
        parallel_tool_calls: false,
        reasoning: { effort: 'medium' },
        stream: true,
      },
      'gpt-5.4',
    );

    expect(body).toEqual({
      model: 'gpt-5.4',
      input: [{ type: 'message', role: 'user', content: 'compact me' }],
      instructions: 'Keep concise',
      tools: [tool],
      parallel_tool_calls: false,
      reasoning: { effort: 'medium' },
    });
    expect('stream' in body).toBe(false);
  });
});
