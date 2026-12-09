import { describe, expect, test } from 'vitest';

import { CHATGPT_ORIGINATOR } from '../../../../../src/constants.ts';
import {
  ensureChatGPTSseContentType,
  injectChatGPTDefaultInstructions,
  prepareChatGPTResponsesRequest,
  stripChatGPTUnsupportedFields,
} from '../../../../../src/pipelines/chat/openai-responses/lib/prepare.ts';
import { getHeader } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { stubUpstreamModel } from '@floway-dev/test-utils';

const standardModel = stubUpstreamModel({
  id: 'gpt-5.4',
  upstreamModelId: 'gpt-5.4',
  endpoints: { openaiResponses: {} },
  upstreamData: { useResponsesLite: false },
});

const liteModel = stubUpstreamModel({
  id: 'gpt-5.4-lite',
  upstreamModelId: 'gpt-5.4-lite',
  endpoints: { openaiResponses: {} },
  upstreamData: { useResponsesLite: true },
});

describe('ChatGPT OpenAI Responses request preparation', () => {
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

  test('computes deterministic sessionId BEFORE injecting Standard default instructions (Q10)', () => {
    const payload: CanonicalOpenAIResponsesPayload = {
      input: [{ type: 'message', role: 'user', content: 'deterministic seed prompt' }],
    };

    const std = prepareChatGPTResponsesRequest({
      op: 'openaiResponses',
      payload,
      inboundHeaders: [],
      model: standardModel,
      openaiDeviceId: 'dev-1',
    });
    const lite = prepareChatGPTResponsesRequest({
      op: 'openaiResponses',
      payload,
      inboundHeaders: [],
      model: liteModel,
      openaiDeviceId: 'dev-1',
    });

    expect(getHeader(std.headers, 'session-id')).toBe(getHeader(lite.headers, 'session-id'));
    expect(std.body.kind).toBe('json');
    if (std.body.kind === 'json') {
      expect((std.body.value as Record<string, unknown>).instructions).toBe("You're a helpful assistant.");
    }
  });

  test('windowId falls back to ${threadId}:0 when caller overrides thread-id (Q6)', () => {
    const prepared = prepareChatGPTResponsesRequest({
      op: 'openaiResponses',
      payload: { input: [{ type: 'message', role: 'user', content: 'hi' }] },
      inboundHeaders: [
        ['session-id', 'sess-1'],
        ['thread-id', 'thread-override'],
      ],
      model: standardModel,
      openaiDeviceId: 'dev-1',
    });

    expect(getHeader(prepared.headers, 'session-id')).toBe('sess-1');
    expect(getHeader(prepared.headers, 'thread-id')).toBe('thread-override');
    expect(getHeader(prepared.headers, 'x-codex-window-id')).toBe('thread-override:0');
  });

  test('never forwards caller originator or image headers into openaiResponses (Q9)', () => {
    const prepared = prepareChatGPTResponsesRequest({
      op: 'openaiResponses',
      payload: { input: [{ type: 'message', role: 'user', content: 'hi' }] },
      inboundHeaders: [
        ['originator', 'chatgpt_cca'],
        ['x-codex-image-turn-id', 'img-turn-1'],
      ],
      model: standardModel,
      openaiDeviceId: 'dev-1',
    });

    expect(getHeader(prepared.headers, 'originator')).toBe(CHATGPT_ORIGINATOR);
    expect(getHeader(prepared.headers, 'x-codex-image-turn-id')).toBeUndefined();
  });

  test('ensureChatGPTSseContentType synthesizes text/event-stream ONLY when absent or empty (Q3)', () => {
    const absent = ensureChatGPTSseContentType({ status: 200, headers: [['x-codex-plan-type', 'plus']] });
    expect(getHeader(absent.headers, 'content-type')).toBe('text/event-stream');

    const empty = ensureChatGPTSseContentType({ status: 200, headers: [['content-type', '   ']] });
    expect(getHeader(empty.headers, 'content-type')).toBe('text/event-stream');

    const html = ensureChatGPTSseContentType({ status: 200, headers: [['content-type', 'text/html; charset=utf-8']] });
    expect(getHeader(html.headers, 'content-type')).toBe('text/html; charset=utf-8');

    const json = ensureChatGPTSseContentType({ status: 200, headers: [['content-type', 'application/json']] });
    expect(getHeader(json.headers, 'content-type')).toBe('application/json');
  });
});
