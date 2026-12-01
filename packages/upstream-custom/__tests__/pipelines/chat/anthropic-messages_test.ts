import { expect, test } from 'vitest';

import type { CustomUpstreamConfig } from '../../../src/config.ts';
import { COUNT_RESULT_BODY_BYTES, decodeJsonWithRawNumbers, nullableCountResult } from '../../../src/pipelines/common/lib/http.ts';
import { createDialJsonResultStage } from '../../../src/pipelines/common/stages/dial-json-result.ts';
import { createFilterIngressHeadersStage } from '../../../src/pipelines/common/stages/filter-ingress-headers.ts';
import { customPipelines } from '../../../src/pipelines/index.ts';
import { baseConfig, baseModel, baseUpstream, decodeJsonBody, runPipeline } from '../../fixtures.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesCountTokensResult } from '@floway-dev/protocols/anthropic-messages';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const messagesPayload = { model: 'public-model', messages: [] };

test('anthropicMessagesCountTokens normalizes alternate total_tokens into input_tokens without leaking total_tokens', async () => {
  const { host, call } = runPipeline(
    customPipelines.anthropicMessagesCountTokens,
    {
      'http.headers': [['anthropic-beta', 'beta-1']],
      upstream: baseUpstream,
      model: baseModel,
      payload: messagesPayload,
    },
    async (url, init) => {
      expect(url).toBe('https://custom.test/prefix/anthropic/count_tokens');
      expect(decodeJsonBody(init)).toEqual({ model: 'native-model', messages: [] });
      expect(new Headers(init.headers).get('anthropic-beta')).toBe('beta-1');
      return new Response('{"total_tokens":7,"vendor_count":2e0}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  );
  const answer = await call;
  expect(answer.http?.status).toBe(200);
  if (answer.outcome.kind !== 'result' || answer.outcome.result === null) throw new Error('Expected count result');
  expect(answer.outcome.result.input_tokens).toBe(7);
  expect(Object.hasOwn(answer.outcome.result, 'total_tokens')).toBe(false);
  expect(JSON.stringify(answer.outcome.result)).toBe('{"vendor_count":2e0,"input_tokens":7}');
  host.discard(call);
  host.close();
});

test.each([
  {
    name: 'native input_tokens alongside upstream total_tokens',
    body: { input_tokens: 3, total_tokens: 7 },
    expectedStatus: 200,
    outcome: { kind: 'result', result: { input_tokens: 3, total_tokens: 7 } },
  },
  {
    name: 'fractional alternate total_tokens',
    body: { total_tokens: 1.5 },
    expectedStatus: 502,
    outcome: { kind: 'error', source: 'upstream' },
  },
  {
    name: 'invalid native input_tokens alongside valid total_tokens',
    body: { input_tokens: null, total_tokens: 7 },
    expectedStatus: 502,
    outcome: { kind: 'error', source: 'upstream' },
  },
])('anthropicMessagesCountTokens decodes $name', async ({ body, expectedStatus, outcome }) => {
  const { host, call } = runPipeline(
    customPipelines.anthropicMessagesCountTokens,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: messagesPayload,
    },
    async () => Response.json(body),
  );
  const answer = await call;
  expect(answer).toMatchObject({ http: { status: expectedStatus, body: null }, outcome });
  host.discard(call);
  host.close();
});

test.each([
  { upstreamStatus: 204, expectedStatus: 204, outcome: { kind: 'result', result: null } },
  { upstreamStatus: 205, expectedStatus: 205, outcome: { kind: 'result', result: null } },
  { upstreamStatus: 200, expectedStatus: 502, outcome: { kind: 'error', source: 'upstream' } },
])('anthropicMessagesCountTokens classifies empty response with HTTP $upstreamStatus', async ({ upstreamStatus, expectedStatus, outcome }) => {
  const { host, call } = runPipeline(
    customPipelines.anthropicMessagesCountTokens,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: messagesPayload,
    },
    async () => new Response(null, { status: upstreamStatus }),
  );
  const answer = await call;
  expect(answer).toMatchObject({ http: { status: expectedStatus, body: null }, outcome });
  host.discard(call);
  host.close();
});

test.each([200, 429])('anthropicMessagesCountTokens caps buffered responses exceeding 1 MiB (status %s)', async status => {
  const { host, call, background } = runPipeline(
    customPipelines.anthropicMessagesCountTokens,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: messagesPayload,
    },
    async () => new Response(new Uint8Array(1024 * 1024 + 1), { status }),
  );
  await expect(call).rejects.toThrow('Upstream response body exceeds 1048576 bytes');
  host.discard(call);
  host.close();
  await Promise.all(background);
});

test('anthropicMessagesCountTokens preserves operator anthropic-version rule, ordered ingress duplicates, and response canary', async () => {
  const configured: CustomUpstreamConfig = {
    ...baseConfig,
    ingressHeadersRules: [
      { key: 'x-tag', value: 'before' },
      { key: 'x-tag', value: null },
      { key: 'x-tag', value: 'after' },
      { key: 'anthropic-version', value: 'operator-version' },
    ],
  };
  const canary = createResponseCanary(upstreamFactsFor<'anthropicMessagesCountTokens'>());
  const pipeline = canary.space.compose('test.anthropicCount.canary', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'anthropicMessagesCountTokens'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
    },
    stages: [
      canary.assert,
      createFilterIngressHeadersStage<'anthropicMessagesCountTokens'>('x-api-key'),
      createDialJsonResultStage({
        operation: 'anthropicMessagesCountTokens',
        pathKey: '/messages',
        pathSuffix: '/count_tokens',
        auth: 'x-api-key',
        decodeResult: nullableCountResult(decodeJsonWithRawNumbers(decodeAnthropicMessagesCountTokensResult)),
        maxResultBodyBytes: COUNT_RESULT_BODY_BYTES,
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
      'http.headers': [
        ['X-Tag', 'client-1'],
        ['x-tag', 'client-2'],
        ['x-unlisted', 'dropped'],
        ['anthropic-beta', 'beta-1'],
        ['Anthropic-Beta', 'beta-2'],
        ['x-api-key', 'client-key'],
      ],
      upstream: { ...baseUpstream, config: configured },
      model: baseModel,
      payload: messagesPayload,
    },
    {
      services: createTestUpstreamServices(async (_url, init) => {
        expect(init.headers).toEqual([
          ['anthropic-beta', 'beta-1'],
          ['Anthropic-Beta', 'beta-2'],
          ['x-tag', 'before'],
          ['x-tag', 'client-1'],
          ['x-tag', 'client-2'],
          ['x-tag', 'after'],
          ['anthropic-version', 'operator-version'],
          ['x-api-key', 'wire-key'],
          ['content-type', 'application/json'],
        ]);
        return Response.json({ input_tokens: 3, vendor: 'retained' });
      }),
    },
  );
  await expect(call).resolves.toMatchObject({
    outcome: { kind: 'result', result: { input_tokens: 3, vendor: 'retained' } },
  });
  host.discard(call);
  host.close();
});
