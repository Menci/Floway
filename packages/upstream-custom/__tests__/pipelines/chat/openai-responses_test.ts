import { expect, test } from 'vitest';

import { normalizeDeepSeek } from '../../../src/pipelines/chat/openai-responses/stages/normalize-deepseek.ts';
import { normalizeQwen } from '../../../src/pipelines/chat/openai-responses/stages/normalize-qwen.ts';
import { createDialJsonStreamStage } from '../../../src/pipelines/common/stages/dial-json-stream.ts';
import { createFilterIngressHeadersStage } from '../../../src/pipelines/common/stages/filter-ingress-headers.ts';
import { customPipelines } from '../../../src/pipelines/index.ts';
import { baseModel, baseUpstream, decodeJsonBody, runPipeline, sseBody } from '../../fixtures.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

test('openaiResponses applies DeepSeek and Qwen reasoning.effort=none conversions', async () => {
  for (const [flag, expectedField] of [
    ['vendor-deepseek', { thinking: { type: 'disabled' } }],
    ['vendor-qwen', { enable_thinking: false }],
  ] as const) {
    const { host, call } = runPipeline(
      customPipelines.openaiResponses,
      {
        'http.headers': [],
        upstream: baseUpstream,
        model: { ...baseModel, enabledFlags: [flag] },
        payload: { model: 'public-model', input: [], reasoning: { effort: 'none' } },
      },
      async (url, init) => {
        expect(url).toBe('https://custom.test/prefix/custom-responses');
        expect(decodeJsonBody(init)).toEqual({
          model: 'native-model',
          input: [],
          stream: true,
          ...expectedField,
        });
        return sseBody('data: {"type":"response.completed","response":{"id":"r","object":"response","model":"native-model","output":[],"status":"completed","incomplete_details":null,"error":null}}\n\n');
      },
    );
    const answer = await call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected responses stream');
    const items = [];
    for await (const item of host.read(answer.outcome.stream)) items.push(item);
    expect(items.every(item => item.ok)).toBe(true);
    expect(items.at(-1)).toMatchObject({ ok: true, value: { type: 'response.completed' } });
    host.discard(call);
    host.close();
  }
});

test('openaiResponsesCompact shapes compact payload, appends /compact, and preserves opaque numeric tokens', async () => {
  const { host, call } = runPipeline(
    customPipelines.openaiResponsesCompact,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: {
        model: 'public-model',
        input: [],
        store: false,
        service_tier: 'operator-tier',
        prompt_cache_options: null,
      },
    },
    async (url, init) => {
      expect(url).toBe('https://custom.test/prefix/custom-responses/compact');
      expect(decodeJsonBody(init)).toEqual({
        input: [],
        service_tier: 'operator-tier',
        prompt_cache_options: null,
        model: 'native-model',
      });
      return new Response(
        '{"id":"cmp_1","object":"response.compaction","created_at":1e0,"output":[{"type":"future","vendor":2e0}]}',
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  );
  const answer = await call;
  expect(answer.http?.status).toBe(200);
  if (answer.outcome.kind !== 'result') throw new Error('Expected compact result');
  expect(answer.outcome.result.created_at).toBe(1);
  expect(JSON.stringify(answer.outcome.result)).toBe(
    '{"id":"cmp_1","object":"response.compaction","created_at":1,"output":[{"type":"future","vendor":2e0}]}',
  );
  host.discard(call);
  host.close();
});

test('openaiResponses stages preserve response canary', async () => {
  const canary = createResponseCanary(upstreamFactsFor<'openaiResponses'>());
  const pipeline = canary.space.compose('test.openaiResponses.canary', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiResponses'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    },
    stages: [
      canary.assert,
      createFilterIngressHeadersStage<'openaiResponses'>('bearer'),
      normalizeDeepSeek,
      normalizeQwen,
      createDialJsonStreamStage({
        operation: 'openaiResponses',
        pathKey: '/responses',
        auth: 'bearer',
        decodeStream: decodeOpenAIResponsesStream,
        toOutcome: outcome => outcome,
      }),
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
      model: { ...baseModel, enabledFlags: ['vendor-deepseek'] },
      payload: { model: 'public-model', input: [], reasoning: { effort: 'none' } },
    },
    { services: createTestUpstreamServices(async () => Response.json({ error: { message: 'err' } }, { status: 400 })) },
  );
  const answer = await call;
  expect(answer.outcome.kind).toBe('error');
  host.discard(call);
  host.close();
});
