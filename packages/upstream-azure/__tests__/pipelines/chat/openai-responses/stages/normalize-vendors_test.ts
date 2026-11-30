import { expect, test } from 'vitest';

import { normalizeAzureOpenAIResponsesVendors } from '../../../../../src/pipelines/chat/openai-responses/stages/normalize-vendors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  createResponseCanary,
  createTestUpstreamServices,
  stubUpstreamModelSnapshot,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type FlagId,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const space = upstreamFactsFor<'openaiResponses'>();

const runStage = async (flags: readonly FlagId[], payload: CanonicalOpenAIResponsesPayload) => {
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

  const entry = asEntry(canary.space.compose('test.responses-normalize-vendors', {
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
    stages: [canary.assert, normalizeAzureOpenAIResponsesVendors, canary.inject],
    ending,
  }));

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(entry, {
    'http.headers': [],
    upstream: stubUpstreamSnapshot({ kind: 'azure' }),
    model: stubUpstreamModelSnapshot({ enabledFlags: flags }),
    payload,
  }, { services: createTestUpstreamServices() });
  await call;
  host.discard(call);
  host.close();
  return forwarded!;
};

test('normalizes reasoning.effort none for DeepSeek and Qwen while preserving canary and non-none efforts', async () => {
  const base: CanonicalOpenAIResponsesPayload = {
    model: 'public',
    input: [],
    reasoning: { effort: 'none' },
  };

  expect(await runStage(['vendor-deepseek'], base)).toEqual({
    model: 'public',
    input: [],
    thinking: { type: 'disabled' },
  });

  expect(await runStage(['vendor-qwen'], base)).toEqual({
    model: 'public',
    input: [],
    enable_thinking: false,
  });

  expect(await runStage([], base)).toEqual(base);

  const high: CanonicalOpenAIResponsesPayload = { model: 'public', input: [], reasoning: { effort: 'high' } };
  expect(await runStage(['vendor-deepseek', 'vendor-qwen'], high)).toEqual(high);
});
