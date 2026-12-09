import { describe, expect, test } from 'vitest';

import { geminiGenerateContentPath, geminiModelIdOf } from '../../../src/fetch.ts';
import { resolveCustomHeaders } from '../../../src/pipelines/lib/headers.ts';
import {
  createCustomAnthropicPrepareRequestStage,
  createCustomPrepareRequestStage,
} from '../../../src/pipelines/stages/prepare-request.ts';
import { carryResources, createStream, err, getHeader, isSecret, ok, required, unwrapSecret, type HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  joinBaseAndPath,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

const customConfig = {
  baseUrl: 'https://custom.example.com',
  apiKey: 'sk-test',
  endpoints: { openaiEmbeddings: {}, anthropicMessages: {} },
  ingressHeadersRules: [{ key: 'x-route', value: null }],
  modelsFetch: { enabled: false, authStyle: 'bearer' as const },
};

const geminiConfig = (pathOverrides?: Record<string, string>) => ({
  baseUrl: 'https://generativelanguage.googleapis.com',
  apiKey: 'AIza-secret',
  endpoints: { geminiGenerateContent: {} },
  ...(pathOverrides === undefined ? {} : { pathOverrides }),
  ingressHeadersRules: [],
  modelsFetch: { enabled: false, authStyle: 'x-goog-api-key' as const },
});

const createGeminiGenerateContentStage = () =>
  createCustomPrepareRequestStage(
    'geminiGenerateContent',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => {
      const modelId = geminiModelIdOf(model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, geminiGenerateContentPath(config, modelId, 'streamGenerateContent')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-goog-api-key', inboundHeaders),
        body: { kind: 'json', value: payload },
        ...(modelId === model.upstreamModelId ? {} : { model: { ...model, upstreamModelId: modelId } }),
      };
    },
  );

describe('custom prepare-request stage', () => {
  test('parses config, consumes inbound.http.headers, and populates outbound.http.* fields', async () => {
    const stage = createCustomPrepareRequestStage(
      'openaiEmbeddings',
      ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => ({
        url: `${config.baseUrl}/v1/embeddings`,
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      }),
    );
    expect(stage.name).toBe('custom:openai-embeddings:prepare-request');

    let observed: { url: string; method: string; headers: HttpHeaders; body: HttpRequestBody; hasInbound: boolean } | undefined;

    await runStepStageContract({
      space: upstreamOpSpaces.openaiEmbeddings,
      stage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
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
        'inbound.http.headers': [['X-Route', 'client-a'], ['x-drop', 'no']],
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: customConfig }),
        model: stubUpstreamModel({ upstreamModelId: 'emb-1' }),
        payload: { input: 'hello' },
      },
      services: stubUpstreamServices(),
      next: async req => {
        observed = {
          url: req['outbound.http.url'],
          method: req['outbound.http.method'],
          headers: req['outbound.http.headers'],
          body: req['outbound.http.body'],
          hasInbound: 'inbound.http.headers' in req,
        };
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    expect(observed?.hasInbound).toBe(false);
    expect(observed?.url).toBe('https://custom.example.com/v1/embeddings');
    expect(observed?.method).toBe('POST');
    expect(getHeader(observed!.headers, 'x-route')).toBe('client-a');
    expect(getHeader(observed!.headers, 'x-drop')).toBeUndefined();
    expect(observed?.body).toEqual({ kind: 'json', value: { input: 'hello', model: 'emb-1' } });
  });

  test('forwards flat anthropicBeta and rejects non-custom snapshots', async () => {
    const stage = createCustomAnthropicPrepareRequestStage(
      'anthropicMessages',
      ({ model, payload, anthropicBeta, 'inbound.http.headers': inboundHeaders }, config) => ({
        url: `${config.baseUrl}/v1/messages`,
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-api-key', inboundHeaders, { anthropicBeta }),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      }),
    );
    expect(stage.name).toBe('custom:anthropic-messages:prepare-request');

    let observedHeaders: HttpHeaders = [];
    await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessages,
      stage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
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
        'inbound.http.headers': [],
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: customConfig }),
        model: stubUpstreamModel({ upstreamModelId: 'claude-3' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m'],
      },
      services: stubUpstreamServices(),
      next: async req => {
        observedHeaders = req['outbound.http.headers'];
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });
    expect(getHeader(observedHeaders, 'anthropic-beta')).toBe('context-1m');

    await expect(runStepStageContract({
      space: upstreamOpSpaces.anthropicMessages,
      stage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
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
        'inbound.http.headers': [],
        upstream: stubUpstreamSnapshot({ kind: 'azure', config: {} }),
        model: stubUpstreamModel(),
        payload: { max_tokens: 16, messages: [] },
        anthropicBeta: [],
      },
      services: stubUpstreamServices(),
      next: async () => ({
        'outbound.http.head': ok({ status: 400, headers: [] }),
        response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
      }),
    })).rejects.toThrow('Expected custom upstream record, got azure');
  });

  test('geminiGenerateContent strips trailing slashes on /v1beta/models override, sends x-goog-api-key Secret, and returns updated model when models/ was stripped', async () => {
    const stage = createGeminiGenerateContentStage();
    expect(stage.name).toBe('custom:gemini-generate-content:prepare-request');

    const inputModel = stubUpstreamModel({ upstreamModelId: 'models/gemini-3-flash' });
    let observedUrl = '';
    let observedHeaders: HttpHeaders = [];
    const result = await runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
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
        'inbound.http.headers': [],
        upstream: stubUpstreamSnapshot({
          kind: 'custom',
          config: geminiConfig({ '/v1beta/models': '/v1beta/models/' }),
        }),
        model: inputModel,
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      services: stubUpstreamServices(),
      next: async (req, scope) => {
        observedUrl = req['outbound.http.url'];
        observedHeaders = req['outbound.http.headers'];
        const stream = createStream(scope, () => (async function* () {})());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      },
    });

    expect(observedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');
    const googKey = observedHeaders.find(([name]) => name.toLowerCase() === 'x-goog-api-key')?.[1];
    expect(isSecret(googKey)).toBe(true);
    expect(unwrapSecret(googKey!)).toBe('AIza-secret');
    expect(result.response.response.ok).toBe(true);
    expect(result.response.model).toEqual({ ...inputModel, upstreamModelId: 'gemini-3-flash' });
  });

  test('geminiGenerateContent omits response model when upstreamModelId has no models/ prefix and still emits updated model on error responses', async () => {
    const stage = createGeminiGenerateContentStage();

    const bareOk = await runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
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
        'inbound.http.headers': [],
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: geminiConfig() }),
        model: stubUpstreamModel({ upstreamModelId: 'gemini-3-flash' }),
        payload: { contents: [] },
      },
      services: stubUpstreamServices(),
      next: async (_req, scope) => {
        const stream = createStream(scope, () => (async function* () {})());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      },
    });
    expect(bareOk.response.response.ok).toBe(true);
    expect(bareOk.response.model).toBeUndefined();

    const prefixedModel = stubUpstreamModel({ upstreamModelId: 'models/gemini-3-flash' });
    const prefixedErr = await runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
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
        'inbound.http.headers': [],
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: geminiConfig() }),
        model: prefixedModel,
        payload: { contents: [] },
      },
      services: stubUpstreamServices(),
      next: async () => ({
        'outbound.http.head': ok({ status: 429, headers: [] }),
        response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
      }),
    });
    expect(prefixedErr.response.response.ok).toBe(false);
    if (!prefixedErr.response.response.ok) {
      expect(prefixedErr.response.response.error.kind).toBe('raw');
    }
    expect(prefixedErr.response.model).toEqual({ ...prefixedModel, upstreamModelId: 'gemini-3-flash' });
  });

  test('geminiGenerateContent throws when stripping models/ leaves an empty model id', async () => {
    const stage = createGeminiGenerateContentStage();

    await expect(runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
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
        'inbound.http.headers': [],
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: geminiConfig() }),
        model: stubUpstreamModel({ upstreamModelId: 'models/' }),
        payload: { contents: [] },
      },
      services: stubUpstreamServices(),
      next: async () => ({
        'outbound.http.head': ok({ status: 500, headers: [] }),
        response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
      }),
    })).rejects.toThrow('Invalid Gemini upstream model id');
  });
});
