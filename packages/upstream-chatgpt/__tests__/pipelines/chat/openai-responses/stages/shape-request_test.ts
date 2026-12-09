import { describe, expect, test } from 'vitest';

import { createShapeChatGPTResponsesRequestStage } from '../../../../../src/pipelines/chat/openai-responses/stages/shape-request.ts';
import { err, required } from '@floway-dev/pipeline';
import { runStepStageContract } from '@floway-dev/pipeline/testing';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { UPSTREAM_PIPELINE_REQUEST, UPSTREAM_PIPELINE_RESPONSE, upstreamOpSpaces } from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

const stage = createShapeChatGPTResponsesRequestStage('openaiResponses');

const runShape = async (
  payload: CanonicalOpenAIResponsesPayload,
  useResponsesLite = false,
): Promise<CanonicalOpenAIResponsesPayload> => {
  let received!: CanonicalOpenAIResponsesPayload;
  await runStepStageContract({
    space: upstreamOpSpaces.openaiResponses,
    stage,
    requestSpec: UPSTREAM_PIPELINE_REQUEST,
    responseSpec: UPSTREAM_PIPELINE_RESPONSE,
    childRequestSpec: { payload: required },
    childResponseSpec: { 'http.head': required, response: required },
    request: {
      'inbound.headers': [],
      upstream: stubUpstreamSnapshot({ kind: 'chatgpt' }),
      model: stubUpstreamModel({
        id: 'gpt-5.4',
        upstreamModelId: 'gpt-5.4',
        endpoints: { openaiResponses: {} },
        upstreamData: { useResponsesLite },
      }),
      payload,
    },
    services: stubUpstreamServices(),
    next: async childReq => {
      received = childReq.payload;
      return {
        'http.head': null,
        response: err({ body: { kind: 'none' as const }, source: 'upstream' as const, status: 500 }),
      };
    },
  });
  return received;
};

describe('createShapeChatGPTResponsesRequestStage', () => {
  test('injects default instructions on Standard models when instructions is absent or empty', async () => {
    const out = await runShape({
      model: 'gpt-5.4',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    });
    expect(out.instructions).toBe("You're a helpful assistant.");
  });

  test('preserves absent Lite instructions and caller input untouched', async () => {
    const input: CanonicalOpenAIResponsesPayload['input'] = [
      { type: 'additional_tools', role: 'developer', tools: [] },
      {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'Caller base instructions' }],
        internal_chat_message_metadata_passthrough: { content_item_kinds: ['model.base_instructions'] },
      },
    ];
    const out = await runShape({ model: 'gpt-5.4', input }, true);
    expect(out.instructions).toBeUndefined();
    expect(out.input).toEqual(input);
  });

  test('drops every field Codex rejects with Unsupported parameter', async () => {
    const out = await runShape({
      model: 'gpt-5.4',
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
    } as unknown as CanonicalOpenAIResponsesPayload);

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
});
