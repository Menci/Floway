import { describe, expect, test } from 'vitest';

import { ollamaHeaders } from '../../../src/pipelines/lib/headers.ts';
import {
  createOllamaAnthropicDispatchRequestStage,
  createOllamaDispatchRequestStage,
} from '../../../src/pipelines/stages/dispatch-request.ts';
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

describe('Ollama dispatch-request stage', () => {
  test('uses closed request keys and populates http request fields for standard ops', async () => {
    const stage = createOllamaDispatchRequestStage('openaiEmbeddings', ({ model, payload }, config) => ({
      url: `${config.baseUrl}/v1/embeddings`,
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }));
    expect(stage.name).toBe('ollama:openai-embeddings:dispatch-request');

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
          kind: 'ollama',
          config: { baseUrl: 'http://localhost:11434', apiKey: 'ol-key' },
        }),
        model: stubUpstreamModel({ upstreamModelId: 'nomic-embed-text' }),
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
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    expect(observed?.url).toBe('http://localhost:11434/v1/embeddings');
    expect(observed?.method).toBe('POST');
    expect(getHeader(observed!.headers, 'content-type')).toBe('application/json');
    expect(observed?.body).toEqual({ kind: 'json', value: { input: 'hello', model: 'nomic-embed-text' } });
  });

  test('reads flat anthropicBeta for Anthropic ops and rejects non-ollama snapshots', async () => {
    const stage = createOllamaAnthropicDispatchRequestStage(
      'anthropicMessages',
      ({ model, payload, anthropicBeta }, config) => ({
        url: `${config.baseUrl}/v1/messages`,
        method: 'POST',
        headers: ollamaHeaders(config, { anthropicBeta }),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      }),
      true,
    );
    expect(stage.name).toBe('ollama:anthropic-messages:dispatch-request');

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
          kind: 'ollama',
          config: { baseUrl: 'http://localhost:11434' },
        }),
        model: stubUpstreamModel({ upstreamModelId: 'llama3.3' }),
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
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: {} }),
        model: stubUpstreamModel(),
        payload: { max_tokens: 16, messages: [] },
        anthropicBeta: [],
      },
      services: stubUpstreamServices(),
      next: async () => ({
        'outbound.http.head': ok({ status: 400, headers: [] }),
        response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
      }),
    })).rejects.toThrow('Expected ollama upstream record, got custom');
  });
});
