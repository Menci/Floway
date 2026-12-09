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
  test('populates outbound http fields, emits resolved model, and short-circuits on selection error', async () => {
    const stage = createKimiCodeDispatchRequestStage('openaiChatCompletions', ({ payload }, config) => ok({
      url: kimiCodeUrl(config, '/chat/completions'),
      method: 'POST',
      headers: kimiCodeJsonHeaders(config),
      body: { kind: 'json', value: { ...payload, model: 'kimi-for-coding-highspeed', stream: true } },
      resolvedModelId: 'kimi-for-coding-highspeed',
      armProbes: false,
    }));
    expect(stage.name).toBe('kimi-code:openai-chat-completions:dispatch-request');

    const inputModel = stubUpstreamModel({ upstreamModelId: 'kimi-for-coding' });
    let observed: { url: string; method: string; headers: HttpHeaders; body: HttpRequestBody } | undefined;
    const okRes = await runStepStageContract({
      space: upstreamOpSpaces.openaiChatCompletions,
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
      allowShortCircuit: true,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code', config: kimiCodeConfig }),
        model: inputModel,
        payload: { messages: [{ role: 'user', content: 'hi' }] },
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

    expect(observed?.url).toBe('https://api.kimi.com/coding/v1/chat/completions');
    expect(observed?.method).toBe('POST');
    expect(getHeader(observed!.headers, 'content-type')).toBe('application/json');
    expect(observed?.body).toEqual({
      kind: 'json',
      value: { messages: [{ role: 'user', content: 'hi' }], model: 'kimi-for-coding-highspeed', stream: true },
    });
    expect(okRes.response.model).toEqual({ ...inputModel, upstreamModelId: 'kimi-for-coding-highspeed' });

    const shortCircuitStage = createKimiCodeDispatchRequestStage('openaiResponses', () => err({
      'outbound.http.head': ok({ status: 400, headers: [] }),
      response: err({
        kind: 'protocol',
        error: { error: { type: 'invalid_request_error', message: 'unsupported' } },
      }),
    }));
    expect(shortCircuitStage.name).toBe('kimi-code:openai-responses:dispatch-request');

    let calledNext = false;
    const shortRes = await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: shortCircuitStage,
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
          'outbound.http.head': ok({ status: 500, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });
    expect(calledNext).toBe(false);
    expect(shortRes.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(shortRes.response.model).toBeUndefined();
    expect(shortRes.response['outbound.http.head']).toEqual({ ok: true, value: { status: 400, headers: [] } });
    expect(shortRes.response.response.ok).toBe(false);
    if (!shortRes.response.response.ok) {
      expect(shortRes.response.response.error.kind).toBe('protocol');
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
        resolvedModelId: model.upstreamModelId,
        armProbes: false,
      }),
    );
    expect(stage.name).toBe('kimi-code:anthropic-messages-count-tokens:dispatch-request');

    const inputModel = stubUpstreamModel({ upstreamModelId: 'kimi-for-coding' });
    let observedHeaders: HttpHeaders = [];
    const countRes = await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessagesCountTokens,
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
      allowShortCircuit: true,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code', config: kimiCodeConfig }),
        model: inputModel,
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
    expect(countRes.response.model).toEqual(inputModel);

    await expect(runStepStageContract({
      space: upstreamOpSpaces.anthropicMessagesCountTokens,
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
      allowShortCircuit: true,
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
    })).rejects.toThrow('Expected kimi-code upstream snapshot, got custom');
  });
});
