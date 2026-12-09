import { describe, expect, test } from 'vitest';

import { kimiCodeJsonHeaders, kimiCodeUrl } from '../../../src/fetch.ts';
import {
  createKimiCodeAnthropicDispatchRequestStage,
  createKimiCodeDispatchRequestStage,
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
  jsonUpstreamError,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

const kimiCodeConfig = {
  region: 'china',
  apiKey: 'sk-kimi-test',
};

describe('Kimi Code dispatch-request stage', () => {
  test('populates http fields for standard ops and short-circuits on selection error', async () => {
    const stage = createKimiCodeDispatchRequestStage('openaiChatCompletions', ({ model, payload }, config) => ok({
      url: kimiCodeUrl(config, '/chat/completions'),
      method: 'POST',
      headers: kimiCodeJsonHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId, stream: true } },
      armProbes: false,
    }));
    expect(stage.name).toBe('kimi-code:openai-chat-completions:dispatch-request');

    let observed: { url: string; method: string; headers: HttpHeaders; body: HttpRequestBody } | undefined;
    await runStepStageContract({
      space: upstreamOpSpaces.openaiChatCompletions,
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
      allowShortCircuit: true,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code', config: kimiCodeConfig }),
        model: stubUpstreamModel({ upstreamModelId: 'kimi-for-coding' }),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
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

    expect(observed?.url).toBe('https://api.kimi.com/coding/v1/chat/completions');
    expect(observed?.method).toBe('POST');
    expect(getHeader(observed!.headers, 'content-type')).toBe('application/json');
    expect(observed?.body).toEqual({
      kind: 'json',
      value: { messages: [{ role: 'user', content: 'hi' }], model: 'kimi-for-coding', stream: true },
    });

    const shortCircuitStage = createKimiCodeDispatchRequestStage('openaiResponses', () =>
      err(jsonUpstreamError('rejected', 400, { error: 'unsupported' })));
    expect(shortCircuitStage.name).toBe('kimi-code:openai-responses:dispatch-request');

    let calledNext = false;
    const shortRes = await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: shortCircuitStage,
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
      allowShortCircuit: true,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code', config: kimiCodeConfig }),
        model: stubUpstreamModel({ upstreamModelId: 'kimi-for-coding' }),
        payload: { input: [] },
      },
      services: stubUpstreamServices(),
      next: async () => {
        calledNext = true;
        return {
          response: err({ kind: 'http' as const, head: { status: 500, headers: [] }, body: new Uint8Array() }),
        };
      },
    });
    expect(calledNext).toBe(false);
    expect(shortRes.response.response.ok).toBe(false);
    if (!shortRes.response.response.ok) {
      expect(shortRes.response.response.error.kind).toBe('rejected');
    }
  });

  test('reads flat anthropicBeta for Anthropic ops and rejects non-kimi-code snapshots', async () => {
    const stage = createKimiCodeAnthropicDispatchRequestStage(
      'anthropicMessagesCountTokens',
      ({ model, payload, anthropicBeta }, config) => ok({
        url: kimiCodeUrl(config, '/messages/count_tokens'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config, anthropicBeta),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
        armProbes: false,
      }),
    );
    expect(stage.name).toBe('kimi-code:anthropic-messages-count-tokens:dispatch-request');

    let observedHeaders: HttpHeaders = [];
    await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessagesCountTokens,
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
      allowShortCircuit: true,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code', config: kimiCodeConfig }),
        model: stubUpstreamModel({ upstreamModelId: 'kimi-for-coding' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m'],
      },
      services: stubUpstreamServices(),
      next: async req => {
        observedHeaders = req['http.headers'];
        return {
          response: err({ kind: 'http' as const, head: { status: 400, headers: [] }, body: new Uint8Array() }),
        };
      },
    });
    expect(getHeader(observedHeaders, 'anthropic-beta')).toBe('context-1m');

    await expect(runStepStageContract({
      space: upstreamOpSpaces.anthropicMessagesCountTokens,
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
      allowShortCircuit: true,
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
    })).rejects.toThrow('Expected kimi-code upstream snapshot, got custom');
  });
});
