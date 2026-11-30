import { expect, test } from 'vitest';

import { parseAzureResult, serializeJsonBody } from '../../../../src/pipelines/common/lib/http.ts';
import { createAzureDialStage } from '../../../../src/pipelines/common/stages/dial.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

test('createAzureDialStage forwards only lightweight prepare state to parse and omits payload before httpTerminal', async () => {
  const space = upstreamFactsFor<'openaiEmbeddings'>();
  const canary = createResponseCanary(space);
  let observedParseContext: Record<string, unknown> | undefined;
  let observedPayloadAtTerminal = true;

  const dial = createAzureDialStage<'openaiEmbeddings', { readonly tag: string }>({
    name: 'test.azure.stateful-dial',
    prepare: ({ endpoint, model, payload }) => ({
      url: `${endpoint}/openai/v1/embeddings`,
      ...serializeJsonBody({ ...payload, model: model.upstreamModelId }),
      state: { tag: 'lightweight' },
    }),
    parse: context => {
      observedParseContext = { ...context };
      return parseAzureResult(context.http, context.failure, context.scope, () => ({ ok: true, value: { data: [] } }));
    },
  });

  const inspect = space.defineStage({
    name: 'test.inspect',
    through: {
      request: {
        needs: { 'http.body': required<Uint8Array | null>() },
        provides: {},
        consumes: [],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    async execute(facts, scope) {
      observedPayloadAtTerminal = Object.hasOwn(facts, 'payload');
      return await scope.next(facts);
    },
  });

  const entry = asEntry(canary.space.compose('test.dial-state', {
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
    stages: [canary.assert, dial, inspect, canary.inject],
    ending: httpTerminal,
  }));

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    entry,
    {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ kind: 'azure', config: { endpoint: 'https://example.openai.azure.com', apiKey: 'az-key' } }),
      model: stubUpstreamModelSnapshot({ upstreamModelId: 'embed-prod' }),
      payload: { model: 'public', input: 'large-body' },
    },
    { services: createTestUpstreamServices(async () => Response.json({ data: [] })) },
  );
  await expect(call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: { data: [] } },
  });
  host.discard(call);
  host.close();

  expect(observedPayloadAtTerminal).toBe(false);
  expect(observedParseContext).toBeDefined();
  expect(Object.hasOwn(observedParseContext!, 'payload')).toBe(false);
  expect(observedParseContext!.state).toEqual({ tag: 'lightweight' });
});
