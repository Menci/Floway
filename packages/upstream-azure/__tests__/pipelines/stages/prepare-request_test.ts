import { describe, expect, test } from 'vitest';

import { anthropicHeaders, openAiHeaders } from '../../../src/pipelines/lib/headers.ts';
import {
  createAzureAnthropicPrepareRequestStage,
  createAzurePrepareRequestStage,
} from '../../../src/pipelines/stages/prepare-request.ts';
import { err, getHeader, ok, required, type HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

describe('Azure prepare-request stage', () => {
  test('uses closed request keys and populates http request fields for standard ops', async () => {
    const stage = createAzurePrepareRequestStage('openaiEmbeddings', ({ model, payload }, config) => ({
      url: `${config.endpoint}/openai/v1/embeddings`,
      method: 'POST',
      headers: openAiHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }));
    expect(stage.name).toBe('azure:openai-embeddings:prepare-request');

    let observed: { url: string; method: string; headers: HttpHeaders; body: HttpRequestBody } | undefined;

    await runStepStageContract({
      space: upstreamOpSpaces.openaiEmbeddings,
      stage,
      requestSpec: UPSTREAM_CLOSED_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: {
        ...UPSTREAM_CLOSED_REQUEST,
        'outbound.http.url': required,
        'outbound.http.method': required,
        'outbound.http.headers': required,
        'outbound.http.body': required,
      },
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({
          kind: 'azure',
          config: { endpoint: 'https://example.openai.azure.com', apiKey: 'az-key' },
        }),
        model: stubUpstreamModel({ upstreamModelId: 'emb-deploy' }),
        payload: { input: 'hello' },
      },
      services: stubUpstreamServices(),
      next: async req => {
        observed = {
          url: req['outbound.http.url'],
          method: req['outbound.http.method'],
          headers: req['outbound.http.headers'],
          body: req['outbound.http.body'],
        };
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw', body: { kind: 'none' } }),
        };
      },
    });

    expect(observed?.url).toBe('https://example.openai.azure.com/openai/v1/embeddings');
    expect(observed?.method).toBe('POST');
    expect(getHeader(observed!.headers, 'content-type')).toBe('application/json');
    expect(observed?.body).toEqual({ kind: 'json', value: { input: 'hello', model: 'emb-deploy' } });
  });

  test('reads flat anthropicBeta without inbound.http.headers for Anthropic ops', async () => {
    const stage = createAzureAnthropicPrepareRequestStage('anthropicMessages', ({ model, payload, anthropicBeta }, config) => ({
      url: 'https://example.services.ai.azure.com/anthropic/v1/messages',
      method: 'POST',
      headers: anthropicHeaders(config, anthropicBeta),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }));
    expect(stage.name).toBe('azure:anthropic-messages:prepare-request');

    let observedHeaders: HttpHeaders = [];
    await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessages,
      stage,
      requestSpec: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: {
        ...UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
        'outbound.http.url': required,
        'outbound.http.method': required,
        'outbound.http.headers': required,
        'outbound.http.body': required,
      },
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({
          kind: 'azure',
          config: { endpoint: 'https://example.services.ai.azure.com/anthropic', apiKey: 'az-key' },
        }),
        model: stubUpstreamModel({ upstreamModelId: 'claude-prod' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m'],
      },
      services: stubUpstreamServices(),
      next: async req => {
        observedHeaders = req['outbound.http.headers'];
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw', body: { kind: 'none' } }),
        };
      },
    });

    expect(getHeader(observedHeaders, 'anthropic-beta')).toBe('context-1m');
  });

  test('rejects non-azure upstream snapshots', async () => {
    const stage = createAzurePrepareRequestStage('openaiEmbeddings', ({ model, payload }, config) => ({
      url: `${config.endpoint}/openai/v1/embeddings`,
      method: 'POST',
      headers: openAiHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }));

    await expect(runStepStageContract({
      space: upstreamOpSpaces.openaiEmbeddings,
      stage,
      requestSpec: UPSTREAM_CLOSED_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: {
        ...UPSTREAM_CLOSED_REQUEST,
        'outbound.http.url': required,
        'outbound.http.method': required,
        'outbound.http.headers': required,
        'outbound.http.body': required,
      },
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: {} }),
        model: stubUpstreamModel(),
        payload: { input: 'hello' },
      },
      services: stubUpstreamServices(),
      next: async () => ({
        'outbound.http.head': ok({ status: 400, headers: [] }),
        response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
      }),
    })).rejects.toThrow('Expected azure upstream record, got custom');
  });
});
