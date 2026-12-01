import { expect, test } from 'vitest';

import { fillAzureOpenAIResponsesCompactNamespaceDescriptions } from '../../../../../src/pipelines/chat/openai-responses-compact/stages/fill-namespace-descriptions.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesCompactPayload, OpenAIResponsesTool } from '@floway-dev/protocols/openai-responses';
import {
  createResponseCanary,
  createTestUpstreamServices,
  stubUpstreamModelSnapshot,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const emptyNamespace: OpenAIResponsesTool = { type: 'namespace', name: 'functions', description: '', tools: [] };

test('fillAzureOpenAIResponsesCompactNamespaceDescriptions fills empty descriptions in compact input and preserves canary', async () => {
  const space = upstreamFactsFor<'openaiResponsesCompact'>();
  const canary = createResponseCanary(space);
  let forwarded: CanonicalOpenAIResponsesCompactPayload | undefined;

  const ending = space.defineStage({
    name: 'test.ending',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiResponsesCompact'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
    },
    async execute(facts) {
      forwarded = facts.payload;
      return { http: null, outcome: { kind: 'result', result: { id: 'cmp_1', object: 'response.compaction', output: [] } } };
    },
  });

  const entry = asEntry(canary.space.compose('test.compact-fill-namespaces', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiResponsesCompact'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
    },
    stages: [canary.assert, fillAzureOpenAIResponsesCompactNamespaceDescriptions, canary.inject],
    ending,
  }));

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(entry, {
    'http.headers': [],
    upstream: stubUpstreamSnapshot({ kind: 'azure' }),
    model: stubUpstreamModelSnapshot(),
    payload: {
      model: 'public',
      input: [{ type: 'additional_tools', role: 'developer', tools: [emptyNamespace] }],
    },
  }, { services: createTestUpstreamServices() });
  await call;
  host.discard(call);
  host.close();

  expect(forwarded).toEqual({
    model: 'public',
    input: [{ type: 'additional_tools', role: 'developer', tools: [{ ...emptyNamespace, description: 'Tools in the functions namespace.' }] }],
  });
});
