import { expect, test } from 'vitest';

import { fillAzureOpenAIResponsesNamespaceDescriptions } from '../../../../../src/pipelines/chat/openai-responses/stages/fill-namespace-descriptions.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload, OpenAIResponsesTool } from '@floway-dev/protocols/openai-responses';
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
const nonEmptyNamespace: OpenAIResponsesTool = { type: 'namespace', name: 'custom', description: 'Already described.', tools: [] };

test('fillAzureOpenAIResponsesNamespaceDescriptions fills empty descriptions across tools, additional_tools, and tool_search_output', async () => {
  const space = upstreamFactsFor<'openaiResponses'>();
  const canary = createResponseCanary(space);
  let forwarded: CanonicalOpenAIResponsesPayload | undefined;

  const ending = space.defineStage({
    name: 'test.ending',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiResponses'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
    },
    async execute(facts) {
      forwarded = facts.payload;
      return { http: null, outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'stub' } } } };
    },
  });

  const entry = asEntry(canary.space.compose('test.responses-fill-namespaces', {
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
    stages: [canary.assert, fillAzureOpenAIResponsesNamespaceDescriptions, canary.inject],
    ending,
  }));

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(entry, {
    'http.headers': [],
    upstream: stubUpstreamSnapshot({ kind: 'azure' }),
    model: stubUpstreamModelSnapshot(),
    payload: {
      model: 'public',
      tools: [emptyNamespace, nonEmptyNamespace],
      input: [
        { type: 'additional_tools', role: 'developer', tools: [emptyNamespace] },
        { type: 'tool_search_output', call_id: 'ts_1', execution: 'client', tools: [emptyNamespace] },
      ],
    },
  }, { services: createTestUpstreamServices() });
  await call;
  host.discard(call);

  expect(forwarded).toEqual({
    model: 'public',
    tools: [
      { ...emptyNamespace, description: 'Tools in the functions namespace.' },
      nonEmptyNamespace,
    ],
    input: [
      { type: 'additional_tools', role: 'developer', tools: [{ ...emptyNamespace, description: 'Tools in the functions namespace.' }] },
      { type: 'tool_search_output', call_id: 'ts_1', execution: 'client', tools: [{ ...emptyNamespace, description: 'Tools in the functions namespace.' }] },
    ],
  });
  expect(emptyNamespace.description).toBe('');

  const untouched: CanonicalOpenAIResponsesPayload = { model: 'public', tools: [nonEmptyNamespace], input: [] };
  const call2 = host.run(entry, {
    'http.headers': [],
    upstream: stubUpstreamSnapshot({ kind: 'azure' }),
    model: stubUpstreamModelSnapshot(),
    payload: untouched,
  }, { services: createTestUpstreamServices() });
  await call2;
  host.discard(call2);
  host.close();

  expect(forwarded).toEqual(untouched);
});
