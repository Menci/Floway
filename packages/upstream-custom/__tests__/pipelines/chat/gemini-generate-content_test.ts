import { expect, test } from 'vitest';

import type { CustomUpstreamConfig } from '../../../src/config.ts';
import { geminiGenerateContentCountTokensDial } from '../../../src/pipelines/chat/gemini-generate-content-count-tokens/stages/dial.ts';
import { createFilterIngressHeadersStage } from '../../../src/pipelines/common/stages/filter-ingress-headers.ts';
import { customPipelines } from '../../../src/pipelines/index.ts';
import { baseConfig, baseModel, baseUpstream, decodeJsonBody, runPipeline, sseBody } from '../../fixtures.ts';
import { HttpTransportError, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const geminiModel: UpstreamModelSnapshot = { ...baseModel, upstreamModelId: 'models/native/model' };
const geminiPayload: UpstreamPayload<'geminiGenerateContent'> = {
  contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
};
const geminiCountPayload: UpstreamPayload<'geminiGenerateContentCountTokens'> = {
  generateContentRequest: {
    ...geminiPayload,
    model: 'public-model',
    systemInstruction: { parts: [{ text: 'be brief' }] },
  },
};

test('geminiGenerateContent streams via :streamGenerateContent?alt=sse with x-goog-api-key and no model in body', async () => {
  const configured: CustomUpstreamConfig = {
    ...baseConfig,
    baseUrl: 'https://gemini-proxy.example/api?api-version=1',
    pathOverrides: { '/v1beta/models': '/v1beta/models/' },
  };
  const { host, call } = runPipeline(
    customPipelines.geminiGenerateContent,
    {
      'http.headers': [],
      upstream: { ...baseUpstream, config: configured },
      model: geminiModel,
      payload: geminiPayload,
    },
    async (url, init) => {
      expect(url).toBe('https://gemini-proxy.example/api/v1beta/models/native%2Fmodel:streamGenerateContent?api-version=1&alt=sse');
      expect(decodeJsonBody(init)).toEqual(geminiPayload);
      expect(new Headers(init.headers).get('x-goog-api-key')).toBe('wire-key');
      expect(new Headers(init.headers).get('authorization')).toBeNull();
      return sseBody('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n\n');
    },
  );
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected Gemini stream');
  const events = [];
  for await (const item of host.read(answer.outcome.stream)) events.push(item);
  expect(events).toEqual([
    { ok: true, value: { candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] } },
  ]);
  host.discard(call);
  host.close();
});

test('geminiGenerateContent formats dial transport errors as 500 INTERNAL and 200 non-SSE responses as 502 UNAVAILABLE', async () => {
  const dialOutage = runPipeline(
    customPipelines.geminiGenerateContent,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: geminiModel,
      payload: geminiPayload,
    },
    async () => {
      throw new HttpTransportError(new Error('stream dial failed'));
    },
  );
  await expect(dialOutage.call).resolves.toMatchObject({
    http: null,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          code: 500,
          status: 'INTERNAL',
          message: 'stream dial failed',
          details: expect.arrayContaining([
            expect.objectContaining({ '@type': 'type.googleapis.com/google.rpc.DebugInfo' }),
            expect.objectContaining({ '@type': 'type.googleapis.com/google.protobuf.Struct' }),
          ]),
        },
      },
    },
  });
  dialOutage.host.discard(dialOutage.call);
  dialOutage.host.close();

  const nonSse = runPipeline(
    customPipelines.geminiGenerateContent,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: geminiModel,
      payload: geminiPayload,
    },
    async () => Response.json({ candidates: [] }),
  );
  await expect(nonSse.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          code: 502,
          status: 'UNAVAILABLE',
          message: expect.stringContaining('a stream is required'),
        },
      },
    },
  });
  nonSse.host.discard(nonSse.call);
  nonSse.host.close();
});

test('geminiGenerateContentCountTokens wraps contents/generateContentRequest and preserves raw numeric extensions', async () => {
  const { host, call } = runPipeline(
    customPipelines.geminiGenerateContentCountTokens,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: geminiModel,
      payload: { contents: geminiPayload.contents },
    },
    async (url, init) => {
      expect(url).toBe('https://custom.test/prefix/gemini/models/native%2Fmodel:countTokens');
      expect(decodeJsonBody(init)).toEqual({
        generateContentRequest: {
          contents: geminiPayload.contents,
          model: 'models/native/model',
        },
      });
      return new Response('{"totalTokens":12.0,"cachedContentTokenCount":2e0}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  );
  const answer = await call;
  if (answer.outcome.kind !== 'result' || answer.outcome.result === null) throw new Error('Expected count result');
  expect(answer.outcome.result.totalTokens).toBe(12);
  expect(JSON.stringify(answer.outcome.result)).toBe('{"totalTokens":12,"cachedContentTokenCount":2e0}');
  host.discard(call);
  host.close();
});

test('geminiGenerateContentCountTokens pairs gateway INTERNAL errors with 500, damaged 2xx with 502 UNAVAILABLE, and preserves upstream errors', async () => {
  // Pre-header dial failure -> gateway INTERNAL error uses code 500 (not 502).
  const dialOutage = runPipeline(
    customPipelines.geminiGenerateContentCountTokens,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: geminiModel,
      payload: geminiCountPayload,
    },
    async () => {
      throw new HttpTransportError(new Error('dial failed', { cause: new Error('peer reset') }));
    },
  );
  await expect(dialOutage.call).resolves.toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          code: 500,
          status: 'INTERNAL',
          message: 'dial failed',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.DebugInfo',
              stackEntries: expect.arrayContaining([expect.stringContaining('dial failed')]),
            },
            {
              '@type': 'type.googleapis.com/google.protobuf.Struct',
              value: {
                type: 'internal_error',
                name: 'HttpTransportError',
                cause: {
                  name: 'Error',
                  message: 'dial failed',
                  stack: expect.any(String),
                  cause: { name: 'Error', message: 'peer reset', stack: expect.any(String) },
                },
              },
            },
          ],
        },
      },
    },
  });
  dialOutage.host.discard(dialOutage.call);
  dialOutage.host.close();

  // Upstream 500 plain text -> HTTP 500 paired with INTERNAL.
  const plain500 = runPipeline(
    customPipelines.geminiGenerateContentCountTokens,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: geminiModel,
      payload: geminiCountPayload,
    },
    async () => new Response('upstream crashed', { status: 500 }),
  );
  await expect(plain500.call).resolves.toMatchObject({
    http: { status: 500, body: null },
    outcome: { kind: 'error', source: 'upstream', error: { error: { code: 500, status: 'INTERNAL', message: 'upstream crashed' } } },
  });
  plain500.host.discard(plain500.call);
  plain500.host.close();

  // Damaged 200 empty body -> HTTP 502 paired with UNAVAILABLE (never INTERNAL with 502).
  const empty200 = runPipeline(
    customPipelines.geminiGenerateContentCountTokens,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: geminiModel,
      payload: geminiCountPayload,
    },
    async () => new Response(null, { status: 200 }),
  );
  await expect(empty200.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream', error: { error: { code: 502, status: 'UNAVAILABLE' } } },
  });
  empty200.host.discard(empty200.call);
  empty200.host.close();

  // Upstream non-2xx JSON -> status and body preserved directly.
  const upstreamJson = runPipeline(
    customPipelines.geminiGenerateContentCountTokens,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: geminiModel,
      payload: geminiCountPayload,
    },
    async () => Response.json({ error: { code: 502, status: 'INTERNAL', message: 'upstream verbatim' } }, { status: 502 }),
  );
  await expect(upstreamJson.call).resolves.toMatchObject({
    http: { status: 502, body: null },
    outcome: { kind: 'error', source: 'upstream', error: { error: { code: 502, status: 'INTERNAL', message: 'upstream verbatim' } } },
  });
  upstreamJson.host.discard(upstreamJson.call);
  upstreamJson.host.close();
});

test.each([204, 205])('geminiGenerateContentCountTokens returns null result for HTTP %s', async status => {
  const { host, call } = runPipeline(
    customPipelines.geminiGenerateContentCountTokens,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: geminiModel,
      payload: geminiCountPayload,
    },
    async () => new Response(null, { status }),
  );
  await expect(call).resolves.toMatchObject({
    http: { status, body: null },
    outcome: { kind: 'result', result: null },
  });
  host.discard(call);
  host.close();
});

test('geminiGenerateContentCountTokens stages preserve response canary', async () => {
  const canary = createResponseCanary(upstreamFactsFor<'geminiGenerateContentCountTokens'>());
  const pipeline = canary.space.compose('test.geminiCount.canary', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
    },
    stages: [
      canary.assert,
      createFilterIngressHeadersStage<'geminiGenerateContentCountTokens'>('x-goog-api-key'),
      geminiGenerateContentCountTokensDial,
      canary.inject,
    ],
    ending: httpTerminal,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: geminiModel,
      payload: geminiCountPayload,
    },
    { services: createTestUpstreamServices(async () => Response.json({ totalTokens: 5 })) },
  );
  await expect(call).resolves.toMatchObject({
    outcome: { kind: 'result', result: { totalTokens: 5 } },
  });
  host.discard(call);
  host.close();
});
