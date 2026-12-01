import { expect, test } from 'vitest';

import type { CustomAuthStyle, CustomIngressHeaderRule, CustomUpstreamConfig } from '../../../../src/config.ts';
import { applyAuthAndContentType, applyIngressHeaderRules } from '../../../../src/pipelines/common/lib/headers.ts';
import { createFilterIngressHeadersStage } from '../../../../src/pipelines/common/stages/filter-ingress-headers.ts';
import { baseConfig, baseModel, baseUpstream } from '../../../fixtures.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const runFilterStage = async (
  auth: CustomAuthStyle,
  rules: CustomIngressHeaderRule[],
  incoming: HttpHeaders,
): Promise<HttpHeaders> => {
  const baseSpace = upstreamFactsFor<'openaiEmbeddings'>();
  const canary = createResponseCanary(baseSpace);
  let observedHeaders: HttpHeaders | undefined;

  const captureEnding = canary.space.defineStage({
    name: 'test.capture',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      },
    },
    async execute(facts) {
      observedHeaders = facts['http.headers'];
      return { http: null, outcome: { kind: 'result', result: {} } };
    },
  });

  const pipeline = canary.space.compose('test.filterIngressHeaders', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [
      canary.assert,
      createFilterIngressHeadersStage<'openaiEmbeddings'>(auth),
      canary.inject,
    ],
    ending: captureEnding,
  });

  const config: CustomUpstreamConfig = { ...baseConfig, ingressHeadersRules: rules };
  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    asEntry(pipeline),
    {
      'http.headers': incoming,
      upstream: { ...baseUpstream, config },
      model: baseModel,
      payload: { model: 'public-model', input: 'hello' },
    },
    { services: createTestUpstreamServices() },
  );
  await call;
  host.discard(call);
  host.close();

  if (observedHeaders === undefined) throw new Error('Expected capture ending to run');
  return observedHeaders;
};

test('filterIngressHeaders applies passthrough, configured, empty, and duplicate rules in order without mutating input', async () => {
  const incoming: HttpHeaders = [
    ['X-Tag', 'client-1'],
    ['x-tag', 'client-2'],
    ['x-unlisted', 'dropped'],
    ['authorization', 'Bearer client-token'],
    ['x-api-key', 'client-key'],
    ['anthropic-beta', 'beta-1'],
    ['Anthropic-Beta', 'beta-2'],
  ];
  const snapshot = incoming.map(([k, v]) => [k, v]);

  const rules: CustomIngressHeaderRule[] = [
    { key: 'x-tag', value: 'before' },
    { key: 'x-tag', value: null },
    { key: 'x-tag', value: 'after' },
    { key: 'x-empty', value: '' },
    { key: 'x-absent-passthrough', value: null },
  ];

  const anthropicFiltered = await runFilterStage('x-api-key', rules, incoming);
  expect(anthropicFiltered).toEqual([
    ['anthropic-beta', 'beta-1'],
    ['Anthropic-Beta', 'beta-2'],
    ['x-tag', 'before'],
    ['x-tag', 'client-1'],
    ['x-tag', 'client-2'],
    ['x-tag', 'after'],
    ['x-empty', ''],
  ]);

  const bearerFiltered = await runFilterStage('bearer', rules, incoming);
  expect(bearerFiltered).toEqual([
    ['x-tag', 'before'],
    ['x-tag', 'client-1'],
    ['x-tag', 'client-2'],
    ['x-tag', 'after'],
    ['x-empty', ''],
  ]);

  const geminiFiltered = await runFilterStage('x-goog-api-key', rules, incoming);
  expect(geminiFiltered).toEqual(bearerFiltered);

  expect(incoming).toEqual(snapshot);
});

test('filterIngressHeaders replaces client-sent values when a header has only configured rules', async () => {
  const incoming: HttpHeaders = [
    ['X-Route', 'client-a'],
    ['x-route', 'client-b'],
  ];
  const filtered = await runFilterStage(
    'bearer',
    [
      { key: 'x-route', value: '' },
      { key: 'x-route', value: 'configured' },
    ],
    incoming,
  );
  expect(filtered).toEqual([
    ['x-route', ''],
    ['x-route', 'configured'],
  ]);
});

test('applyAuthAndContentType wraps only API keys in Secret, replaces existing credentials, and keeps operator headers plain', () => {
  const configured: CustomUpstreamConfig = {
    ...baseConfig,
    ingressHeadersRules: [
      { key: 'x-custom', value: 'plain-value' },
      { key: 'anthropic-version', value: 'operator-version' },
    ],
  };

  for (const [auth, authHeader] of [
    ['bearer', 'authorization'],
    ['x-api-key', 'x-api-key'],
    ['x-goog-api-key', 'x-goog-api-key'],
  ] as const) {
    const filtered = applyIngressHeaderRules([], configured, auth);
    const wire = applyAuthAndContentType([[authHeader, 'stale-credential'], ...filtered], configured, auth, 'application/json');

    expect(wire.find(([name]) => name === 'x-custom')?.[1]).toBe('plain-value');
    const credentials = wire.filter(([name]) => name.toLowerCase() === authHeader);
    expect(credentials).toHaveLength(1);
    const credential = credentials[0]?.[1];
    expect(typeof credential).toBe('object');
    expect(String(credential)).toBe('[secret]');
    expect(JSON.stringify(wire)).not.toContain('wire-key');
    expect(JSON.stringify(wire)).not.toContain('stale-credential');
  }

  const anthropicWire = applyAuthAndContentType(
    applyIngressHeaderRules([], configured, 'x-api-key'),
    configured,
    'x-api-key',
    'application/json',
  );
  expect(anthropicWire.filter(([name]) => name === 'anthropic-version')).toEqual([
    ['anthropic-version', 'operator-version'],
  ]);

  const anonymousWire = applyAuthAndContentType(
    applyIngressHeaderRules([], { ...configured, apiKey: '', ingressHeadersRules: [] }, 'x-api-key'),
    { ...configured, apiKey: '', ingressHeadersRules: [] },
    'x-api-key',
    'application/json',
  );
  expect(anonymousWire).toEqual([['content-type', 'application/json']]);
});
