import { describe, expect, test } from 'vitest';

import {
  kimiCodeSelectAnthropicMessagesCountTokensModelStage,
  kimiCodeSelectAnthropicMessagesModelStage,
  kimiCodeSelectOpenAIChatCompletionsModelStage,
  kimiCodeSelectOpenAIResponsesModelStage,
} from '../../../src/pipelines/stages/select-model.ts';
import { err, ok } from '@floway-dev/pipeline';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

describe('Kimi Code select-model stages', () => {
  test('OpenAI select-model stages update model for downstream and response, and short-circuit 400 on fast-only mismatch', async () => {
    expect(kimiCodeSelectOpenAIChatCompletionsModelStage.name).toBe('kimi-code:openai-chat-completions:select-model');
    expect(kimiCodeSelectOpenAIResponsesModelStage.name).toBe('kimi-code:openai-responses:select-model');

    const dualModel = stubUpstreamModel({
      id: 'kimi-k3.1-pro',
      upstreamModelId: 'k3.1-pro',
      upstreamData: { standardModelId: 'k3.1-pro', fastModelId: 'k3.1-pro-highspeed' },
    });
    let downstreamModelId: string | undefined;
    const okRes = await runStepStageContract({
      space: upstreamOpSpaces.openaiChatCompletions,
      stage: kimiCodeSelectOpenAIChatCompletionsModelStage,
      requestSpec: UPSTREAM_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      allowShortCircuit: true,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: dualModel,
        payload: { messages: [{ role: 'user', content: 'hi' }], service_tier: 'fast' },
      },
      services: stubUpstreamServices(),
      next: async req => {
        downstreamModelId = req.model.upstreamModelId;
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    expect(downstreamModelId).toBe('k3.1-pro-highspeed');
    expect(okRes.response.model).toEqual({ ...dualModel, upstreamModelId: 'k3.1-pro-highspeed' });

    const fastOnlyModel = stubUpstreamModel({
      id: 'kimi-k2.7-code',
      upstreamModelId: 'kimi-for-coding-highspeed',
      upstreamData: { fastModelId: 'kimi-for-coding-highspeed' },
    });
    let calledNext = false;
    const shortRes = await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: kimiCodeSelectOpenAIResponsesModelStage,
      requestSpec: UPSTREAM_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      allowShortCircuit: true,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: fastOnlyModel,
        payload: { input: [], service_tier: 'standard' },
      },
      services: stubUpstreamServices(),
      next: async () => {
        calledNext = true;
        return {
          'outbound.http.head': ok({ status: 500, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    expect(calledNext).toBe(false);
    expect(shortRes.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(shortRes.response.model).toBeUndefined();
    expect(shortRes.response['outbound.http.head']).toEqual(ok({ status: 400, headers: [] }));
    expect(shortRes.response.response.ok).toBe(false);
    if (!shortRes.response.response.ok) {
      expect(shortRes.response.response.error.kind).toBe('protocol');
    }
  });

  test('Anthropic select-model stages resolve speed lane and reject unsupported fast requests with Anthropic 400', async () => {
    expect(kimiCodeSelectAnthropicMessagesModelStage.name).toBe('kimi-code:anthropic-messages:select-model');
    expect(kimiCodeSelectAnthropicMessagesCountTokensModelStage.name).toBe('kimi-code:anthropic-messages-count-tokens:select-model');

    const dualModel = stubUpstreamModel({
      id: 'kimi-k3.1-pro',
      upstreamModelId: 'k3.1-pro',
      upstreamData: { standardModelId: 'k3.1-pro', fastModelId: 'k3.1-pro-highspeed' },
    });
    let downstreamModelId: string | undefined;
    const countRes = await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessagesCountTokens,
      stage: kimiCodeSelectAnthropicMessagesCountTokensModelStage,
      requestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      allowShortCircuit: true,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: dualModel,
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], speed: 'fast' },
        anthropicBeta: [],
      },
      services: stubUpstreamServices(),
      next: async req => {
        downstreamModelId = req.model.upstreamModelId;
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({ input_tokens: 4 }),
        };
      },
    });

    expect(downstreamModelId).toBe('k3.1-pro-highspeed');
    expect(countRes.response.model).toEqual({ ...dualModel, upstreamModelId: 'k3.1-pro-highspeed' });

    const standardOnlyModel = stubUpstreamModel({
      id: 'kimi-k3',
      upstreamModelId: 'k3',
      upstreamData: { standardModelId: 'k3' },
    });
    let calledNext = false;
    const rejectedRes = await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessages,
      stage: kimiCodeSelectAnthropicMessagesModelStage,
      requestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      allowShortCircuit: true,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: standardOnlyModel,
        payload: { max_tokens: 16, messages: [], speed: 'fast' },
        anthropicBeta: [],
      },
      services: stubUpstreamServices(),
      next: async () => {
        calledNext = true;
        return {
          'outbound.http.head': ok({ status: 500, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    expect(calledNext).toBe(false);
    expect(rejectedRes.response.model).toBeUndefined();
    expect(rejectedRes.response['outbound.http.head']).toEqual(ok({ status: 400, headers: [] }));
    expect(rejectedRes.response.response).toMatchObject({
      ok: false,
      error: {
        kind: 'protocol',
        error: { type: 'error', error: { type: 'invalid_request_error' } },
      },
    });
  });
});
