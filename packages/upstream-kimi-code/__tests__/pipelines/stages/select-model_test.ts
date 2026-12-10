import { describe, expect, test } from 'vitest';

import {
  kimiCodeSelectAnthropicModelStage,
  kimiCodeSelectOpenAIModelStage,
} from '../../../src/pipelines/stages/select-model.ts';
import { compose, defineTerminal, err, ok, required, type Result } from '@floway-dev/pipeline';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamModel,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

describe('Kimi Code select-model stages', () => {
  test('OpenAI select-model stage updates model for downstream and short-circuits 400 on fast-only mismatch', async () => {
    expect(kimiCodeSelectOpenAIModelStage.name).toBe('kimi-code:select-openai-model');

    const dualModel = stubUpstreamModel({
      id: 'kimi-k3.1-pro',
      upstreamModelId: 'k3.1-pro',
      upstreamData: { standardModelId: 'k3.1-pro', fastModelId: 'k3.1-pro-highspeed' },
    });
    let downstreamModelId: string | undefined;
    const chatPipeline = compose({
      name: 'test:kimi-select-openai-chat',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiChatCompletions],
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        kimiCodeSelectOpenAIModelStage,
        defineTerminal({
          name: 'test:capture-openai-chat-model',
          request: { model: required<UpstreamModel>() },
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
          },
          execute: async req => {
            downstreamModelId = req.model.upstreamModelId;
            return {
              'outbound.http.head': ok({ status: 400, headers: [] }),
              response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
            };
          },
        }),
      ],
    });
    await runPipeline(
      chatPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: dualModel,
        payload: { messages: [{ role: 'user', content: 'hi' }], service_tier: 'fast' },
      },
      stubUpstreamServices(),
    );

    expect(downstreamModelId).toBe('k3.1-pro-highspeed');

    const fastOnlyModel = stubUpstreamModel({
      id: 'kimi-k2.7-code',
      upstreamModelId: 'kimi-for-coding-highspeed',
      upstreamData: { fastModelId: 'kimi-for-coding-highspeed' },
    });
    let calledNext = false;
    const responsesPipeline = compose({
      name: 'test:kimi-select-openai-responses',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        kimiCodeSelectOpenAIModelStage,
        defineTerminal({
          name: 'test:capture-openai-responses-short-circuit',
          request: { model: required<UpstreamModel>() },
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
          },
          execute: async () => {
            calledNext = true;
            return {
              'outbound.http.head': ok({ status: 500, headers: [] }),
              response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
            };
          },
        }),
      ],
    });
    const shortRes = await runPipeline(
      responsesPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: fastOnlyModel,
        payload: { input: [], service_tier: 'standard' },
      },
      stubUpstreamServices(),
    );

    expect(calledNext).toBe(false);
    expect(shortRes.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(shortRes.response['outbound.http.head']).toEqual(ok({ status: 400, headers: [] }));
    expect(shortRes.response.response.ok).toBe(false);
    if (!shortRes.response.response.ok) {
      expect(shortRes.response.response.error.kind).toBe('protocol');
    }
  });

  test('Anthropic select-model stage resolves speed lane and rejects unsupported fast requests with Anthropic 400', async () => {
    expect(kimiCodeSelectAnthropicModelStage.name).toBe('kimi-code:select-anthropic-model');

    const dualModel = stubUpstreamModel({
      id: 'kimi-k3.1-pro',
      upstreamModelId: 'k3.1-pro',
      upstreamData: { standardModelId: 'k3.1-pro', fastModelId: 'k3.1-pro-highspeed' },
    });
    let downstreamModelId: string | undefined;
    const countTokensPipeline = compose({
      name: 'test:kimi-select-anthropic-count-tokens',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        kimiCodeSelectAnthropicModelStage,
        defineTerminal({
          name: 'test:capture-anthropic-model',
          request: { model: required<UpstreamModel>() },
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'anthropicMessagesCountTokens'>, UpstreamOperationError<'anthropicMessagesCountTokens'>>>(),
          },
          execute: async req => {
            downstreamModelId = req.model.upstreamModelId;
            return {
              'outbound.http.head': ok({ status: 200, headers: [] }),
              response: ok({ input_tokens: 4 }),
            };
          },
        }),
      ],
    });
    await runPipeline(
      countTokensPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: dualModel,
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], speed: 'fast' },
        anthropicBeta: [],
      },
      stubUpstreamServices(),
    );

    expect(downstreamModelId).toBe('k3.1-pro-highspeed');

    const standardOnlyModel = stubUpstreamModel({
      id: 'kimi-k3',
      upstreamModelId: 'k3',
      upstreamData: { standardModelId: 'k3' },
    });
    let calledNext = false;
    const messagesPipeline = compose({
      name: 'test:kimi-select-anthropic-messages',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        kimiCodeSelectAnthropicModelStage,
        defineTerminal({
          name: 'test:capture-anthropic-short-circuit',
          request: { model: required<UpstreamModel>() },
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
          },
          execute: async () => {
            calledNext = true;
            return {
              'outbound.http.head': ok({ status: 500, headers: [] }),
              response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
            };
          },
        }),
      ],
    });
    const rejectedRes = await runPipeline(
      messagesPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: standardOnlyModel,
        payload: { max_tokens: 16, messages: [], speed: 'fast' },
        anthropicBeta: [],
      },
      stubUpstreamServices(),
    );

    expect(calledNext).toBe(false);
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
