import { expect, test } from 'vitest';

import {
  chatFactsFor,
  type ChatAttemptTarget,
} from '../../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createChatFailoverStage } from '../../../../../../src/data-plane/pipelines/chat/common/stages/chat-failover.ts';
import type { SelectedCandidate, UsageObservation } from '../../../../../../src/data-plane/pipelines/common/facts.ts';
import { createTestGatewayServices, createTestHost, httpHead } from '../../../common/helpers.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { ChatTargetApi, UpstreamModelSnapshot, UpstreamOutcome, UpstreamSnapshot } from '@floway-dev/upstream';

const samplePayload: OpenAIChatCompletionsPayloadEx = {
  model: 'gpt-test',
  messages: [{ role: 'user', content: 'hi' }],
};

test('chat-failover aborts and discards losing candidates, stamps targetApi on translation, and preserves canary', async () => {
  const space = chatFactsFor<'openaiChatCompletions'>();
  const canary = createResponseCanary(space);
  const failover = createChatFailoverStage('openaiChatCompletions');

  let firstAborted = false;
  let firstUsageSettled = false;

  const terminal = canary.space.defineStage({
    name: 'test.failover-ending',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        target: required<ChatTargetApi>(),
        payload: required<OpenAIChatCompletionsPayloadEx>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        usage: optional<Deferred<UsageObservation>>(),
      },
    },
    async execute(facts, scope) {
      if (facts.upstream.id === 'up_1') {
        const usage = scope.createDeferred(producer => new Promise<UsageObservation>(resolve => {
          producer.signal.addEventListener('abort', () => {
            firstAborted = true;
            firstUsageSettled = true;
            resolve({ kind: 'upstream-error' });
          }, { once: true });
        }));
        return {
          http: httpHead(503, [['retry-after', '30']]),
          outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'busy' } } },
          usage,
        };
      }
      const stream = scope.createStream(async function* () {
        yield {
          ok: true as const,
          value: {
            id: 'cmpl_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: facts.model.id,
            choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' as const }],
          },
        };
      });
      return {
        http: httpHead(200),
        outcome: { kind: 'stream', stream },
      };
    },
  });

  const entry = asEntry(canary.space.compose('test.chat-failover', {
    entry: {
      payload: required<OpenAIChatCompletionsPayloadEx>(),
      targets: required<readonly ChatAttemptTarget<'openaiChatCompletions'>[]>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      usage: optional<Deferred<UsageObservation>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [canary.assert, failover, canary.inject],
    ending: terminal,
  }));

  const targets: readonly ChatAttemptTarget<'openaiChatCompletions'>[] = [
    {
      upstream: stubUpstreamSnapshot({ id: 'up_1', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'm1', upstreamModelId: 'm1' }),
      operation: 'openaiChatCompletions',
      payload: samplePayload,
    },
    {
      upstream: stubUpstreamSnapshot({ id: 'up_2', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'm2', upstreamModelId: 'm2' }),
      operation: 'geminiGenerateContent',
      payload: samplePayload,
    },
  ];

  const { host, errors, flushBackground } = createTestHost();
  const { services } = createTestGatewayServices();
  const call = host.run(entry, { payload: samplePayload, targets }, { services });
  const answer = await call;

  expect(answer.outcome.kind).toBe('stream');
  expect(answer.candidate.upstream.id).toBe('up_2');
  expect(answer.candidate.targetApi).toBe('geminiGenerateContent');
  expect(firstAborted).toBe(true);

  if (answer.outcome.kind === 'stream') {
    for await (const _item of host.read(answer.outcome.stream)) {
      // consume winning stream
    }
  }
  host.discard(call);
  host.close();
  await flushBackground();
  expect(firstUsageSettled).toBe(true);
  expect(errors).toEqual([]);
});

test('chat-failover prefers the earliest Retry-After when all candidates fail', async () => {
  const space = chatFactsFor<'openaiChatCompletions'>();
  const failover = createChatFailoverStage('openaiChatCompletions');

  const terminal = space.defineStage({
    name: 'test.failover-retry-after',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        target: required<ChatTargetApi>(),
        payload: required<OpenAIChatCompletionsPayloadEx>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(facts) {
      const retryAfter = facts.upstream.id === 'up_fast' ? '5' : '60';
      return {
        http: httpHead(429, [['retry-after', retryAfter]]),
        outcome: { kind: 'error', source: 'upstream', error: { from: facts.upstream.id } },
      };
    },
  });

  const entry = asEntry(space.compose('test.chat-failover-retry-after', {
    entry: {
      payload: required<OpenAIChatCompletionsPayloadEx>(),
      targets: required<readonly ChatAttemptTarget<'openaiChatCompletions'>[]>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [failover],
    ending: terminal,
  }));

  const targets: readonly ChatAttemptTarget<'openaiChatCompletions'>[] = [
    {
      upstream: stubUpstreamSnapshot({ id: 'up_fast', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'm1', upstreamModelId: 'm1' }),
      operation: 'openaiChatCompletions',
      payload: samplePayload,
    },
    {
      upstream: stubUpstreamSnapshot({ id: 'up_slow', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'm2', upstreamModelId: 'm2' }),
      operation: 'openaiChatCompletions',
      payload: samplePayload,
    },
  ];

  const { host, errors, flushBackground } = createTestHost();
  const { services } = createTestGatewayServices();
  const call = host.run(entry, { payload: samplePayload, targets }, { services });
  const answer = await call;

  expect(answer.outcome.kind).toBe('error');
  expect(answer.candidate.upstream.id).toBe('up_fast');
  expect(answer.candidate.targetApi).toBeUndefined();
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});

test('chat-failover stops immediately when scope.signal aborts without scheduling the next candidate', async () => {
  const space = chatFactsFor<'openaiChatCompletions'>();
  const failover = createChatFailoverStage('openaiChatCompletions');
  const tried: string[] = [];
  const { controller, host, errors, flushBackground } = createTestHost();

  const terminal = space.defineStage({
    name: 'test.failover-abort-stop',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        target: required<ChatTargetApi>(),
        payload: required<OpenAIChatCompletionsPayloadEx>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(facts) {
      tried.push(facts.upstream.id);
      controller.abort(new Error('client cancelled'));
      return {
        http: httpHead(503),
        outcome: { kind: 'error', source: 'upstream', error: { from: facts.upstream.id } },
      };
    },
  });

  const entry = asEntry(space.compose('test.chat-failover-abort', {
    entry: {
      payload: required<OpenAIChatCompletionsPayloadEx>(),
      targets: required<readonly ChatAttemptTarget<'openaiChatCompletions'>[]>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [failover],
    ending: terminal,
  }));

  const targets: readonly ChatAttemptTarget<'openaiChatCompletions'>[] = [
    {
      upstream: stubUpstreamSnapshot({ id: 'up_first', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'm1', upstreamModelId: 'm1' }),
      operation: 'openaiChatCompletions',
      payload: samplePayload,
    },
    {
      upstream: stubUpstreamSnapshot({ id: 'up_never', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'm2', upstreamModelId: 'm2' }),
      operation: 'openaiChatCompletions',
      payload: samplePayload,
    },
  ];

  const { services } = createTestGatewayServices();
  const call = host.run(entry, { payload: samplePayload, targets }, { services });
  const answer = await call;

  expect(tried).toEqual(['up_first']);
  expect(answer.outcome.kind).toBe('error');
  expect(answer.candidate.upstream.id).toBe('up_first');
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});
