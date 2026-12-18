import { describe, expect, test } from 'vitest';

import { customPipelines } from '../../src/pipelines/index.ts';
import { isReplayableBody, readReplayableBody, type FetchInit } from '@floway-dev/http';
import { getHeader, getHeaders, isSecret, unwrapSecret } from '@floway-dev/pipeline';
import { jsonResponse, runPipeline, sseResponse } from '@floway-dev/test-utils';
import { parseDecisionRequest } from '@floway-dev/translate/decision';
import type { HttpCaptureRequest } from '@floway-dev/upstream';
import {
  createTestEgressWebSocketService,
  stubIncrementalByteHasher,
  stubUpstreamModel,
  stubUpstreamResponsesSession,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/upstream/testing';

const readBodyJson = async (body: FetchInit['body']): Promise<Record<string, unknown>> => {
  const init = isReplayableBody(body) ? await readReplayableBody(body) : (body ?? null);
  return JSON.parse(await new Response(init).text()) as Record<string, unknown>;
};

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
  test('sends a Gemini Decisions key in x-goog-api-key and other decision dialects as a bearer token', async () => {
    const captured: HttpCaptureRequest[] = [];
    const snapshot = stubUpstreamSnapshot({
      kind: 'custom',
      config: {
        baseUrl: 'https://custom.example.com',
        apiKey: 'sk-test',
        endpoints: {},
        ingressHeadersRules: [],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
      },
    });
    const services = stubUpstreamServices({
      http: {
        capture: captureRecorder(captured),
        fetcher: () => async url => url.endsWith('/v1/decisions')
          ? jsonResponse({ answers: [{ type: 'predicate', name: 'ok', probability: 1 }] })
          : url.endsWith('/v1beta/decisions')
            ? jsonResponse({ answers: { ok: { type: 'noul', noul: 1, confidence: 1 } } })
            : jsonResponse({ answers: { ok: { type: 'noul', noul: 1 } } }),
      },
    });
    const payload = parseDecisionRequest('typesafe-systemone', {
      model: 'decider',
      state: 'evidence',
      questions: { ok: { type: 'noul', instructions: 'ok?' } },
    }).request;

    for (const protocol of ['typesafe-systemone', 'openai-decisions', 'gemini-decisions'] as const) {
      const { response } = await runPipeline(
        customPipelines.decision,
        {
          'inbound.http.headers': [],
          upstream: snapshot,
          model: stubUpstreamModel({ upstreamModelId: 'decider', decisionTarget: { protocol } }),
          payload,
        },
        services,
      );
      expect(response.response.ok).toBe(true);
    }

    expect(captured.map(request => request.url)).toEqual([
      'https://custom.example.com/v1/systemone',
      'https://custom.example.com/v1/decisions',
      'https://custom.example.com/v1beta/decisions',
    ]);
    const sealedHeader = (index: number, name: string) => {
      const value = captured[index]!.headers.find(([header]) => header.toLowerCase() === name)?.[1];
      expect(isSecret(value)).toBe(true);
      return unwrapSecret(value!);
    };
    expect(sealedHeader(0, 'authorization')).toBe('Bearer sk-test');
    expect(sealedHeader(1, 'authorization')).toBe('Bearer sk-test');
    expect(sealedHeader(2, 'x-goog-api-key')).toBe('sk-test');
    expect(captured[2]!.headers.find(([name]) => name.toLowerCase() === 'authorization')).toBeUndefined();
  });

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

  test('openaiResponses chains stored turns scoped by ingressHeadersRules and disables session when retention is 0 or store-false flag is enabled', async () => {
    const rows = new Map<string, { prefixHash: string; responseId: string; expiresAt: number }>();
    const responsesSession = {
      prefixHasher: stubIncrementalByteHasher('custom-test-secret'),
      lookupLongestPrefix: async (_upstreamId: string, hashes: readonly string[], nowMs: number) => {
        for (const h of hashes) {
          const row = rows.get(h);
          if (row !== undefined && row.expiresAt > nowMs) return row;
        }
        return null;
      },
      upsert: async (record: { prefixHash: string; responseId: string; expiresAt: number }) => {
        rows.set(record.prefixHash, { prefixHash: record.prefixHash, responseId: record.responseId, expiresAt: record.expiresAt });
      },
      deleteAncestors: async () => 0,
    };

    const makeSnapshot = (options: {
      readonly retentionSeconds: number;
      readonly baseUrl?: string;
      readonly apiKey?: string;
      readonly responsesPath?: string;
    }) => stubUpstreamSnapshot({
      kind: 'custom',
      config: {
        baseUrl: options.baseUrl ?? 'https://custom.example.com',
        apiKey: options.apiKey ?? 'sk-test',
        endpoints: { openaiResponses: {} },
        ...(options.responsesPath !== undefined ? { pathOverrides: { '/responses': options.responsesPath } } : {}),
        ingressHeadersRules: [
          { key: 'X-Tenant-Id', value: null },
          { key: 'X-Static-Tag', value: 'fixed' },
        ],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: options.retentionSeconds,
      },
    });

    const wireBodies: Record<string, unknown>[] = [];
    const run = async (options: {
      readonly retentionSeconds: number;
      readonly baseUrl?: string;
      readonly apiKey?: string;
      readonly responsesPath?: string;
      readonly input: readonly ({ readonly type: 'message'; readonly role: 'user' | 'assistant'; readonly content: string })[];
      readonly headers: readonly (readonly [string, string])[];
      readonly openaiResponsesStore?: 'preserve' | 'force-false';
    }) => {
      const baseModel = stubUpstreamModel({ upstreamModelId: 'gpt-5' });
      await runPipeline(
        customPipelines.openaiResponses,
        {
          'inbound.http.headers': options.headers,
          upstream: makeSnapshot(options),
          model: options.openaiResponsesStore === undefined
            ? baseModel
            : { ...baseModel, options: { ...baseModel.options, openaiResponsesStore: options.openaiResponsesStore } },
          action: 'generate',
          payload: { input: [...options.input] },
        },
        stubUpstreamServices({
          responsesSession,
          http: {
            fetcher: () => async (_url, init) => {
              wireBodies.push(await readBodyJson(init?.body));
              const n = wireBodies.length;
              const msg = {
                type: 'message',
                id: `msg_${n}`,
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: `Reply ${n}`, annotations: [] }],
              };
              return sseResponse(
                'event: response.completed\n'
                + `data: ${JSON.stringify({
                  type: 'response.completed',
                  sequence_number: 0,
                  response: {
                    id: `resp_${n}`,
                    object: 'response',
                    model: 'gpt-5',
                    status: 'completed',
                    output: [msg],
                    error: null,
                    incomplete_details: null,
                  },
                })}\n\n`,
              );
            },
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
    };

    await run({
      retentionSeconds: 3600,
      headers: [['x-tenant-id', 't-1']],
      input: [{ type: 'message', role: 'user', content: 'hi' }],
    });
    expect(wireBodies[0]!.previous_response_id).toBeUndefined();

    // Same responses URL + API key hits stored state even if ingress headers differ.
    await run({
      retentionSeconds: 3600,
      headers: [['x-tenant-id', 't-2']],
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'same url and key' },
      ],
    });
    expect(wireBodies[1]!.previous_response_id).toBe('resp_1');
    expect(wireBodies[1]!.input).toEqual([{ type: 'message', role: 'user', content: 'same url and key' }]);

    // Changing API key isolates the scope key cleanly.
    await run({
      retentionSeconds: 3600,
      apiKey: 'sk-other',
      headers: [['x-tenant-id', 't-1']],
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'other api key' },
      ],
    });
    expect(wireBodies[2]!.previous_response_id).toBeUndefined();

    // Changing baseUrl or /responses path override isolates the scope key cleanly.
    await run({
      retentionSeconds: 3600,
      baseUrl: 'https://other.example.com',
      headers: [['x-tenant-id', 't-1']],
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'other url' },
      ],
    });
    expect(wireBodies[3]!.previous_response_id).toBeUndefined();

    await run({
      retentionSeconds: 3600,
      responsesPath: '/v2/responses',
      headers: [['x-tenant-id', 't-1']],
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'other responses path' },
      ],
    });
    expect(wireBodies[4]!.previous_response_id).toBeUndefined();

    await run({
      retentionSeconds: 0,
      headers: [['x-tenant-id', 't-1']],
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'retention zero' },
      ],
    });
    expect(wireBodies[5]!.previous_response_id).toBeUndefined();

    await run({
      retentionSeconds: 3600,
      headers: [['x-tenant-id', 't-1']],
      openaiResponsesStore: 'force-false',
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'flag disabled' },
      ],
    });
    expect(wireBodies[6]!.previous_response_id).toBeUndefined();
  });

  test('openaiResponses routes over wss:// only when openaiResponsesWebSocket is enabled, keeping ingress rules and Bearer auth', async () => {
    const ws = createTestEgressWebSocketService({
      onSend: (_body, socket) => {
        socket.pushText(JSON.stringify({
          type: 'response.completed',
          sequence_number: 0,
          response: {
            id: 'resp_ws_custom',
            object: 'response',
            model: 'gpt-5',
            status: 'completed',
            output: [{
              type: 'message',
              id: 'm1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'WS reply', annotations: [] }],
            }],
            error: null,
            incomplete_details: null,
          },
        }));
      },
    });
    const httpUrls: string[] = [];

    const makeSnap = (wsEnabled: boolean) => stubUpstreamSnapshot({
      kind: 'custom',
      config: {
        baseUrl: 'https://custom.example.com',
        apiKey: 'sk-custom',
        endpoints: { openaiResponses: {} },
        pathOverrides: { '/responses': '/v2/responses' },
        ingressHeadersRules: [{ key: 'x-tenant', value: null }],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: 0,
        openaiResponsesWebSocket: wsEnabled,
      },
    });

    const services = stubUpstreamServices({
      egressWebSocket: ws.service,
      responsesSession: stubUpstreamResponsesSession('custom-ws-secret'),
      http: {
        fetcher: () => async url => {
          httpUrls.push(url);
          return sseResponse(
            `data: ${JSON.stringify({
              type: 'response.completed',
              sequence_number: 0,
              response: {
                id: 'resp_http_custom',
                object: 'response',
                model: 'gpt-5',
                status: 'completed',
                output: [],
                error: null,
                incomplete_details: null,
              },
            })}\n\n`,
          );
        },
      },
    });

    // Disabled (default): stays on HTTP even with egressWebSocket present.
    await runPipeline(
      customPipelines.openaiResponses,
      {
        'inbound.http.headers': [['x-tenant', 't1']],
        upstream: makeSnap(false),
        model: stubUpstreamModel({ upstreamModelId: 'gpt-5' }),
        action: 'generate',
        payload: { input: [{ type: 'message', role: 'user', content: 'hi' }] },
      },
      services,
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const _item of host.open(res.response.value.body)) { /* drain */ }
          }
        },
      },
    );
    expect(httpUrls).toEqual(['https://custom.example.com/v2/responses']);
    expect(ws.dials).toHaveLength(0);

    // Enabled: dials wss:// with Bearer auth + filtered ingress header, no content-type, type: "response.create".
    await runPipeline(
      customPipelines.openaiResponses,
      {
        'inbound.http.headers': [['x-tenant', 't1'], ['x-ignored', 'drop']],
        upstream: makeSnap(true),
        model: stubUpstreamModel({ upstreamModelId: 'gpt-5' }),
        action: 'generate',
        payload: { input: [{ type: 'message', role: 'user', content: 'hi' }], stream: true },
      },
      services,
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const _item of host.open(res.response.value.body)) { /* drain */ }
          }
        },
      },
    );
    expect(ws.dials).toHaveLength(1);
    expect(ws.dials[0]!.url).toBe('wss://custom.example.com/v2/responses');
    expect(ws.dials[0]!.headers.find(([k]) => k.toLowerCase() === 'authorization')?.[1]).toBe('Bearer sk-custom');
    expect(ws.dials[0]!.headers.find(([k]) => k.toLowerCase() === 'x-tenant')?.[1]).toBe('t1');
    expect(ws.dials[0]!.headers.find(([k]) => k.toLowerCase() === 'x-ignored')).toBeUndefined();
    expect(ws.dials[0]!.headers.find(([k]) => k.toLowerCase() === 'content-type')).toBeUndefined();
    expect(ws.sentBodies[0]).toMatchObject({ type: 'response.create', model: 'gpt-5' });
    expect('stream' in ws.sentBodies[0]!).toBe(false);
  });
});
