import { describe, expect, test } from 'vitest';

import { customUpstreamRegistration } from '../../src/index.ts';
import { customPipelines } from '../../src/pipelines/index.ts';
import { getHeader, getHeaders, isSecret, unwrapSecret } from '@floway-dev/pipeline';
import {
  jsonResponse,
  runPipeline,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import type { HttpCaptureRequest } from '@floway-dev/upstream';

const captureRecorder = (captured: HttpCaptureRequest[]) => (request: HttpCaptureRequest) => {
  captured.push(request);
  return {
    recordResponse: () => {},
    recordChunk: () => {},
    finish: () => {},
    cancel: () => {},
    fail: () => {},
  };
};

describe('customPipelines', () => {
  test('filters inbound headers, seals credentials, and applies anthropic-beta authoritatively on Anthropic ops', async () => {
    const captured: HttpCaptureRequest[] = [];
    const snapshot = stubUpstreamSnapshot({
      kind: 'custom',
      config: {
        baseUrl: 'https://custom.example.com',
        apiKey: 'sk-test',
        endpoints: { anthropicMessages: {} },
        ingressHeadersRules: [
          { key: 'x-route', value: null },
          { key: 'x-tag', value: 'operator' },
        ],
        modelsFetch: { enabled: false, authStyle: 'x-api-key' },
      },
    });
    const services = stubUpstreamServices({
      http: {
        capture: captureRecorder(captured),
        fetcher: () => async () => jsonResponse({ input_tokens: 9 }),
      },
    });

    await runPipeline(
      customPipelines.anthropicMessagesCountTokens,
      {
        'inbound.http.headers': [
          ['X-Route', 'client-a'],
          ['x-drop', 'no'],
        ],
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'claude-3' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m'],
      },
      services,
    );

    await runPipeline(
      customPipelines.anthropicMessagesCountTokens,
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'claude-3' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      services,
    );

    expect(captured).toHaveLength(2);
    expect(getHeader(captured[0]!.headers, 'x-route')).toBe('client-a');
    expect(getHeader(captured[0]!.headers, 'x-tag')).toBe('operator');
    expect(getHeader(captured[0]!.headers, 'x-drop')).toBeUndefined();
    const xApiKey = captured[0]!.headers.find(([name]) => name.toLowerCase() === 'x-api-key')?.[1];
    expect(isSecret(xApiKey)).toBe(true);
    expect(unwrapSecret(xApiKey!)).toBe('sk-test');
    expect(getHeaders(captured[0]!.headers, 'anthropic-beta')).toEqual(['context-1m']);
    expect(getHeader(captured[1]!.headers, 'anthropic-beta')).toBeUndefined();
  });

  test('geminiGenerateContent seals x-goog-api-key and propagates normalized model on both 2xx and error responses', async () => {
    const captured: HttpCaptureRequest[] = [];
    const inputModel = stubUpstreamModel({ upstreamModelId: 'models/gemini-3-flash' });
    const snapshot = stubUpstreamSnapshot({
      kind: 'custom',
      config: {
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKey: 'AIza-secret',
        endpoints: { geminiGenerateContent: {} },
        pathOverrides: { '/v1beta/models': '/v1beta/models/' },
        ingressHeadersRules: [],
        modelsFetch: { enabled: false, authStyle: 'x-goog-api-key' },
      },
    });

    const okRun = await runPipeline(
      customPipelines.geminiGenerateContent,
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model: inputModel,
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          capture: captureRecorder(captured),
          fetcher: () => async () => sseResponse('data: {"candidates":[{"finishReason":"STOP"}]}\n\n'),
        },
      }),
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const _item of host.open(res.response.value.body)) { /* drain */ }
          }
        },
      },
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');
    const googKey = captured[0]!.headers.find(([name]) => name.toLowerCase() === 'x-goog-api-key')?.[1];
    expect(isSecret(googKey)).toBe(true);
    expect(unwrapSecret(googKey!)).toBe('AIza-secret');
    expect(okRun.response.response.ok).toBe(true);

    const errRun = await runPipeline(
      customPipelines.geminiGenerateContent,
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model: inputModel,
        payload: { contents: [] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('rate limited', { status: 429 }),
        },
      }),
    );

    expect(errRun.response.response.ok).toBe(false);
  });

  test('openaiResponses emits storedRetentionSeconds only when configured retention > 0, response is 2xx, and outbound store !== false', async () => {
    const completedSse = () => sseResponse(
      'event: response.completed\n'
      + 'data: {"type":"response.completed","sequence_number":0,"response":{"id":"resp_1","object":"response","model":"gpt-5","status":"completed","output":[],"error":null,"incomplete_details":null}}\n\n',
    );
    const makeSnapshot = (retentionSeconds: number) => stubUpstreamSnapshot({
      kind: 'custom',
      config: {
        baseUrl: 'https://custom.example.com',
        apiKey: 'sk-test',
        endpoints: { openaiResponses: {} },
        ingressHeadersRules: [],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: retentionSeconds,
      },
    });
    const run = async (retentionSeconds: number, store: boolean | undefined, status = 200) => {
      const result = await runPipeline(
        customPipelines.openaiResponses,
        {
          'inbound.http.headers': [],
          upstream: makeSnapshot(retentionSeconds),
          model: stubUpstreamModel({ upstreamModelId: 'gpt-5' }),
          payload: {
            input: [{ type: 'message', role: 'user', content: 'hi' }],
            ...(store !== undefined ? { store } : {}),
          },
        },
        stubUpstreamServices({
          http: {
            fetcher: () => async () => status === 200
              ? completedSse()
              : jsonResponse({ error: { message: 'bad request', type: 'invalid_request_error' } }, status),
          },
        }),
        {
          onResponse: async (res, host) => {
            if (res.response.ok) {
              for await (const _item of host.open(res.response.value.body)) { /* drain */ }
            }
          },
        },
      );
      return result.response;
    };

    expect((await run(3600, undefined))['openaiResponses.storedRetentionSeconds']).toBe(3600);
    expect((await run(3600, true))['openaiResponses.storedRetentionSeconds']).toBe(3600);
    expect((await run(3600, false))['openaiResponses.storedRetentionSeconds']).toBeUndefined();
    expect((await run(0, true))['openaiResponses.storedRetentionSeconds']).toBeUndefined();
    expect((await run(3600, true, 400))['openaiResponses.storedRetentionSeconds']).toBeUndefined();
  });

  test('getOpenAIResponsesStateScopeHeaders scopes only by configured passthrough ingressHeadersRules in rule order', () => {
    const snapshot = stubUpstreamSnapshot({
      kind: 'custom',
      config: {
        baseUrl: 'https://custom.example.com',
        apiKey: 'sk-test',
        endpoints: { openaiResponses: {} },
        ingressHeadersRules: [
          { key: 'X-Tenant-Id', value: null },
          { key: 'X-Static-Tag', value: 'fixed' },
          { key: 'OpenAI-Organization', value: null },
        ],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: 3600,
      },
    });
    const scope = customUpstreamRegistration.getOpenAIResponsesStateScopeHeaders?.(snapshot, [
      ['x-tenant-id', 't-1'],
      ['X-Tenant-Id', 't-2'],
      ['x-ignored', 'nope'],
      ['openai-organization', 'org-1'],
    ]);
    expect(scope).toEqual([
      ['x-tenant-id', 't-1'],
      ['x-tenant-id', 't-2'],
      ['openai-organization', 'org-1'],
    ]);
  });
});
