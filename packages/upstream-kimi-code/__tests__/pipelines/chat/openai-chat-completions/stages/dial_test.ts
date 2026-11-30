import { expect, test } from 'vitest';

import { dialOpenAIChatCompletions } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/dial.ts';
import { kimiCodeFactsFor } from '../../../../../src/pipelines/common/facts.ts';
import { record } from '../../../../fixtures.ts';
import { HttpTransportError, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamModelSnapshot, type UpstreamOutcome, type UpstreamSnapshot } from '@floway-dev/upstream';

test('openaiChatCompletions dial consumes payload, provides flat http facts, and preserves response canary', async () => {
  const seenRequests: Array<{ url: string; method: string; headers: HttpHeaders; body: Uint8Array | null; hasPayload: boolean }> = [];
  let mode: 'stream' | 'transport-error' = 'stream';
  const canary = createResponseCanary(kimiCodeFactsFor<'openaiChatCompletions'>());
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
    async execute(facts, scope) {
      seenRequests.push({
        url: facts['http.url'],
        method: facts['http.method'],
        headers: facts['http.headers'],
        body: facts['http.body'],
        hasPayload: Object.hasOwn(facts, 'payload'),
      });
      if (mode === 'transport-error') {
        return { http: null, 'http.error': { kind: 'transport', cause: new HttpTransportError(new Error('dial failed')) } };
      }
      const stream = scope.createStream(async function* () {
        yield { ok: true, value: new TextEncoder().encode('data: {"choices":[]}\n\n') };
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']], body: stream },
      };
    },
  });

  const pipeline = canary.space.compose('test.chat.dial', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      usageModelKey: optional<string>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [dialOpenAIChatCompletions, canary.inject],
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
    payload: { model: 'kimi-k3.1-pro', messages: [], service_tier: 'fast' } satisfies OpenAIChatCompletionsPayloadEx,
  };

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const streamCall = host.run(asEntry(pipeline), entryFacts, { services: createTestUpstreamServices() });
  const streamAnswer = await streamCall;
  assertResponseCanary(streamAnswer, canary.token);
  expect(seenRequests).toHaveLength(1);
  expect(seenRequests[0]).toMatchObject({
    url: 'https://api.kimi.com/coding/v1/chat/completions',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    hasPayload: false,
  });
  expect(seenRequests[0]!.body).toBeInstanceOf(Uint8Array);
  expect(streamAnswer.usageModelKey).toBe('k3.1-pro-highspeed');
  if (streamAnswer.outcome.kind !== 'stream') throw new Error('Expected stream');
  expect(await Array.fromAsync(host.read(streamAnswer.outcome.stream))).toEqual([
    { ok: true, value: { choices: [], service_tier: 'priority' } },
  ]);
  host.discard(streamCall);

  mode = 'transport-error';
  const errorCall = host.run(asEntry(pipeline), entryFacts, { services: createTestUpstreamServices() });
  const errorAnswer = await errorCall;
  assertResponseCanary(errorAnswer, canary.token);
  expect(errorAnswer).toMatchObject({ http: null, outcome: { kind: 'error', source: 'upstream' }, usageModelKey: 'k3.1-pro-highspeed' });
  host.discard(errorCall);

  const localCall = host.run(asEntry(pipeline), {
    ...entryFacts,
    model: stubUpstreamModelSnapshot({
      id: 'kimi-k2.7-code',
      upstreamModelId: 'kimi-for-coding-highspeed',
      upstreamData: { fastModelId: 'kimi-for-coding-highspeed' },
    }),
    payload: { model: 'kimi-k2.7-code', messages: [], service_tier: 'standard' },
  }, { services: createTestUpstreamServices() });
  const localAnswer = await localCall;
  expect(Object.hasOwn(localAnswer, canary.key)).toBe(false);
  expect(localAnswer).toMatchObject({ http: { status: 400, body: null }, outcome: { kind: 'error', source: 'local' } });
  host.discard(localCall);
  host.close();
});
