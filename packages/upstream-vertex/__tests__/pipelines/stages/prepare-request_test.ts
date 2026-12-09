import { describe, expect, test } from 'vitest';

import { vertexAnthropicMessagesUrl, vertexGeminiUrl } from '../../../src/endpoints.ts';
import { anthropicHeaders, JSON_HEADERS } from '../../../src/pipelines/lib/headers.ts';
import {
  createVertexAnthropicPrepareRequestStage,
  createVertexPrepareRequestStage,
} from '../../../src/pipelines/stages/prepare-request.ts';
import { userCredentials, vertexRecord } from '../../fixtures.ts';
import { err, getHeader, required, type HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

const vertexSnapshot = () => toUpstreamSnapshot(vertexRecord({
  projectId: 'demo-proj',
  location: 'global',
  credentials: userCredentials(),
}));

describe('Vertex prepare-request stage', () => {
  test('populates http fields for standard ops', async () => {
    const stage = createVertexPrepareRequestStage('geminiGenerateContent', ({ model, payload }, config) => ({
      method: 'POST',
      url: vertexGeminiUrl(config, model.upstreamModelId, 'streamGenerateContent'),
      headers: JSON_HEADERS,
      body: { kind: 'json', value: payload },
    }));
    expect(stage.name).toBe('vertex:gemini-generate-content:prepare-request');

    let observed: { url: string; method: string; headers: HttpHeaders; body: HttpRequestBody } | undefined;
    await runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage,
      requestSpec: UPSTREAM_CLOSED_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: {
        ...UPSTREAM_CLOSED_REQUEST,
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: vertexSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'gemini-2.5-pro' }),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      services: stubUpstreamServices(),
      next: async req => {
        observed = {
          url: req['http.url'],
          method: req['http.method'],
          headers: req['http.headers'],
          body: req['http.body'],
        };
        return {
          response: err({ kind: 'http' as const, head: { status: 400, headers: [] }, body: new Uint8Array() }),
        };
      },
    });

    expect(observed?.method).toBe('POST');
    expect(observed?.url).toContain('/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    expect(getHeader(observed!.headers, 'content-type')).toBe('application/json');
    expect(observed?.body).toEqual({
      kind: 'json',
      value: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    });
  });

  test('reads flat anthropicBeta for Anthropic ops and rejects non-vertex snapshots', async () => {
    const stage = createVertexAnthropicPrepareRequestStage(
      'anthropicMessages',
      ({ model, payload, anthropicBeta }, config) => ({
        method: 'POST',
        url: vertexAnthropicMessagesUrl(config, model.upstreamModelId),
        headers: anthropicHeaders(anthropicBeta),
        body: { kind: 'json', value: { ...payload, stream: true } },
      }),
    );
    expect(stage.name).toBe('vertex:anthropic-messages:prepare-request');

    let observedHeaders: HttpHeaders = [];
    await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessages,
      stage,
      requestSpec: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: {
        ...UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: vertexSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'claude-sonnet-4-5@20250929' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m-2025-08-07'],
      },
      services: stubUpstreamServices(),
      next: async req => {
        observedHeaders = req['http.headers'];
        return {
          response: err({ kind: 'http' as const, head: { status: 400, headers: [] }, body: new Uint8Array() }),
        };
      },
    });

    expect(getHeader(observedHeaders, 'anthropic-beta')).toBe('context-1m-2025-08-07');

    await expect(runStepStageContract({
      space: upstreamOpSpaces.anthropicMessages,
      stage,
      requestSpec: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: {
        ...UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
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
        response: err({ kind: 'http' as const, head: { status: 400, headers: [] }, body: new Uint8Array() }),
      }),
    })).rejects.toThrow('Expected vertex upstream');
  });
});
