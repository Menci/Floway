import { expect, test } from 'vitest';

import { dialAnthropicMessagesCountTokens } from '../../../../../src/pipelines/chat/anthropic-messages-count-tokens/stages/dial.ts';
import { kimiCodeFactsFor } from '../../../../../src/pipelines/common/facts.ts';
import { record } from '../../../../fixtures.ts';
import { HttpTransportError, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesCountTokensPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamModelSnapshot, type UpstreamOutcome, type UpstreamSnapshot } from '@floway-dev/upstream';

test('anthropicMessagesCountTokens dial consumes payload, omits usageModelKey, rejects total_tokens without input_tokens, and preserves canary', async () => {
  const seenRequests: Array<{ url: string; method: string; hasPayload: boolean }> = [];
  let mode: 'ok' | 'total-tokens-only' | 'transport-error' = 'ok';
  const canary = createResponseCanary(kimiCodeFactsFor<'anthropicMessagesCountTokens'>());
  const ending = canary.space.defineStage({
    name: 'test.http',
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        upstream: required<UpstreamSnapshot>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
      },
    },
    async execute(facts) {
      seenRequests.push({
        url: facts['http.url'],
        method: facts['http.method'],
        hasPayload: Object.hasOwn(facts, 'payload'),
      });
      if (mode === 'transport-error') {
        return { http: null, 'http.error': { kind: 'transport', cause: new HttpTransportError(new Error('dial failed')) } };
      }
      const payload = mode === 'ok' ? { input_tokens: 12 } : { total_tokens: 12 };
      return {
        http: {
          status: 200,
          statusText: 'OK',
          headers: [['content-type', 'application/json']],
          body: new TextEncoder().encode(JSON.stringify(payload)),
        },
      };
    },
  });

  const pipeline = canary.space.compose('test.count-tokens.dial', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<AnthropicMessagesCountTokensPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [dialAnthropicMessagesCountTokens, canary.inject],
    ending,
  });

  const entryFacts = {
    'http.headers': [] as HttpHeaders,
    upstream: toUpstreamSnapshot(record()),
    model: stubUpstreamModelSnapshot({
      id: 'kimi-k3.1-pro',
      upstreamModelId: 'k3.1-pro',
      upstreamData: { standardModelId: 'k3.1-pro', fastModelId: 'k3.1-pro-highspeed' },
    }),
    payload: { model: 'kimi-k3.1-pro', messages: [], speed: 'fast' } satisfies AnthropicMessagesCountTokensPayload,
  };

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const okCall = host.run(asEntry(pipeline), entryFacts, { services: createTestUpstreamServices() });
  const okAnswer = await okCall;
  assertResponseCanary(okAnswer, canary.token);
  expect(seenRequests).toEqual([{ url: 'https://api.kimi.com/coding/v1/messages/count_tokens', method: 'POST', hasPayload: false }]);
  expect(okAnswer).toMatchObject({ http: { status: 200, body: null }, outcome: { kind: 'result', result: { input_tokens: 12 } } });
  expect(okAnswer).not.toHaveProperty('usageModelKey');
  host.discard(okCall);

  mode = 'total-tokens-only';
  const badCall = host.run(asEntry(pipeline), entryFacts, { services: createTestUpstreamServices() });
  const badAnswer = await badCall;
  assertResponseCanary(badAnswer, canary.token);
  expect(badAnswer).toMatchObject({ http: { status: 502, body: null }, outcome: { kind: 'error', source: 'upstream' } });
  expect(badAnswer).not.toHaveProperty('usageModelKey');
  host.discard(badCall);

  mode = 'transport-error';
  const errCall = host.run(asEntry(pipeline), entryFacts, { services: createTestUpstreamServices() });
  const errAnswer = await errCall;
  assertResponseCanary(errAnswer, canary.token);
  expect(errAnswer).toMatchObject({ http: null, outcome: { kind: 'error', source: 'upstream' } });
  expect(errAnswer).not.toHaveProperty('usageModelKey');
  host.discard(errCall);

  const localCall = host.run(asEntry(pipeline), {
    ...entryFacts,
    model: stubUpstreamModelSnapshot({
      id: 'kimi-k3',
      upstreamModelId: 'k3',
      upstreamData: { standardModelId: 'k3' },
    }),
    payload: { model: 'kimi-k3', messages: [], speed: 'fast' },
  }, { services: createTestUpstreamServices() });
  const localAnswer = await localCall;
  expect(Object.hasOwn(localAnswer, canary.key)).toBe(false);
  expect(localAnswer).toMatchObject({ http: { status: 400, body: null }, outcome: { kind: 'error', source: 'local' } });
  host.discard(localCall);
  host.close();
});
