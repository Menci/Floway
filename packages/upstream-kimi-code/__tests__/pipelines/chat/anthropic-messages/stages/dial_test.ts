import { expect, test } from 'vitest';

import { dialAnthropicMessages } from '../../../../../src/pipelines/chat/anthropic-messages/stages/dial.ts';
import { kimiCodeFactsFor } from '../../../../../src/pipelines/common/facts.ts';
import { record } from '../../../../fixtures.ts';
import { HttpTransportError, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamModelSnapshot, type UpstreamOutcome, type UpstreamSnapshot } from '@floway-dev/upstream';

test('anthropicMessages dial consumes payload, provides flat http facts, and preserves response canary', async () => {
  const seenRequests: Array<{ url: string; method: string; hasPayload: boolean }> = [];
  let mode: 'stream' | 'transport-error' = 'stream';
  const canary = createResponseCanary(kimiCodeFactsFor<'anthropicMessages'>());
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
        hasPayload: Object.hasOwn(facts, 'payload'),
      });
      if (mode === 'transport-error') {
        return { http: null, 'http.error': { kind: 'transport', cause: new HttpTransportError(new Error('dial failed')) } };
      }
      const sse = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
      const stream = scope.createStream(async function* () {
        yield { ok: true, value: new TextEncoder().encode(sse) };
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']], body: stream },
      };
    },
  });

  const pipeline = canary.space.compose('test.messages.dial', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<AnthropicMessagesPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      usageModelKey: optional<string>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [dialAnthropicMessages, canary.inject],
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
    payload: { model: 'kimi-k3.1-pro', messages: [], max_tokens: 64, speed: 'fast' } satisfies AnthropicMessagesPayload,
  };

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const streamCall = host.run(asEntry(pipeline), entryFacts, { services: createTestUpstreamServices() });
  const streamAnswer = await streamCall;
  assertResponseCanary(streamAnswer, canary.token);
  expect(seenRequests).toEqual([{ url: 'https://api.kimi.com/coding/v1/messages', method: 'POST', hasPayload: false }]);
  expect(streamAnswer.usageModelKey).toBe('k3.1-pro-highspeed');
  if (streamAnswer.outcome.kind !== 'stream') throw new Error('Expected stream');
  const items = await Array.fromAsync(host.read(streamAnswer.outcome.stream));
  expect(items[0]).toMatchObject({ ok: true, value: { type: 'message_start', message: { usage: { speed: 'fast' } } } });
  host.discard(streamCall);

  mode = 'transport-error';
  const errorCall = host.run(asEntry(pipeline), entryFacts, { services: createTestUpstreamServices() });
  const errorAnswer = await errorCall;
  assertResponseCanary(errorAnswer, canary.token);
  expect(errorAnswer).toMatchObject({ http: null, outcome: { kind: 'error', source: 'upstream' }, usageModelKey: 'k3.1-pro-highspeed' });
  host.discard(errorCall);
  host.close();
});
