import { expect, test } from 'vitest';

import {
  gatewayFactsFor,
  type CandidateEntry,
  type SelectedCandidate,
  type UsageObservation,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createFailoverStage } from '../../../../../src/data-plane/pipelines/common/stages/failover.ts';
import { createTestGatewayServices, createTestHost, httpHead } from '../helpers.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { UpstreamModelSnapshot, UpstreamOutcome, UpstreamSnapshot } from '@floway-dev/upstream';

const candidate = (id: string, rules?: CandidateEntry['rules']): CandidateEntry => ({
  upstream: stubUpstreamSnapshot({ id, kind: 'custom' }),
  model: stubUpstreamModelSnapshot({ id: 'gpt-5', upstreamModelId: `${id}-gpt-5` }),
  ...(rules !== undefined ? { rules } : {}),
});

test('failover retries errors, discards losing calls/resources cleanly, merges targetApi, and preserves response canary', async () => {
  const base = gatewayFactsFor<'openaiEmbeddings'>();
  const canary = createResponseCanary(base);
  const { services } = createTestGatewayServices();
  const abortedUpstreams: string[] = [];

  const downstream = canary.space.defineStage({
    name: 'downstream',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usage: required<Deferred<UsageObservation>>(),
        candidate: optional<SelectedCandidate>(),
      },
    },
    async execute(facts, scope) {
      const usage = scope.createDeferred(producer => new Promise<UsageObservation>(resolve => {
        producer.signal.addEventListener('abort', () => {
          abortedUpstreams.push(facts.upstream.id);
          resolve({ kind: 'local' });
        }, { once: true });
      }));
      if (facts.upstream.id === 'up_1') {
        return {
          http: httpHead(503),
          outcome: { kind: 'error', source: 'upstream', error: 'overloaded' },
          usage,
        };
      }
      return {
        http: httpHead(200),
        outcome: { kind: 'result', result: { object: 'list', model: 'gpt-5', data: [] } },
        usage,
        candidate: { upstream: facts.upstream, model: facts.model, targetApi: 'anthropicMessages' },
      };
    },
  });

  const pipeline = canary.space.compose('test.failover.retry', {
    entry: { candidates: required<readonly CandidateEntry[]>() },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usage: required<Deferred<UsageObservation>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [canary.assert, createFailoverStage<'openaiEmbeddings'>(), canary.inject],
    ending: downstream,
  });

  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(
    asEntry(pipeline),
    {
      candidates: [
        candidate('up_1'),
        candidate('up_2', { reasoning: { effort: 'high' } }),
      ],
    },
    { services },
  );
  const result = await call;

  expect(result.outcome.kind).toBe('result');
  expect(result.candidate.upstream.id).toBe('up_2');
  expect(result.candidate.targetApi).toBe('anthropicMessages');
  expect(result.candidate.aliasRules).toEqual({ reasoning: { effort: 'high' } });
  expect(abortedUpstreams).toEqual(['up_1']);
  host.abort(call).discard();
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});

test('failover selects the failure with the earliest Retry-After and discards all other losing failures', async () => {
  const base = gatewayFactsFor<'openaiEmbeddings'>();
  const { services } = createTestGatewayServices();
  const abortedUpstreams: string[] = [];

  const downstream = base.defineStage({
    name: 'rate-limited',
    request: { needs: { upstream: required<UpstreamSnapshot>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usage: required<Deferred<UsageObservation>>(),
      },
    },
    async execute(facts, scope) {
      const retryAfter = facts.upstream.id === 'up_1' ? '60' : facts.upstream.id === 'up_2' ? '5' : '30';
      return {
        http: httpHead(429, [['retry-after', retryAfter]]),
        outcome: { kind: 'error', source: 'upstream', error: `limited-${facts.upstream.id}` },
        usage: scope.createDeferred(producer => new Promise<UsageObservation>(resolve => {
          producer.signal.addEventListener('abort', () => {
            abortedUpstreams.push(facts.upstream.id);
            resolve({ kind: 'upstream-error' });
          }, { once: true });
        })),
      };
    },
  });

  const pipeline = base.compose('test.failover.retry-after', {
    entry: { candidates: required<readonly CandidateEntry[]>() },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usage: required<Deferred<UsageObservation>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [createFailoverStage<'openaiEmbeddings'>()],
    ending: downstream,
  });

  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(
    asEntry(pipeline),
    { candidates: [candidate('up_1'), candidate('up_2'), candidate('up_3')] },
    { services },
  );
  const result = await call;

  expect(result.candidate.upstream.id).toBe('up_2');
  expect(result.outcome).toEqual({ kind: 'error', source: 'upstream', error: 'limited-up_2' });
  expect(abortedUpstreams).toEqual(['up_1', 'up_3']);
  host.abort(call).discard();
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});

test('failover stops immediately when aborted or when shouldRetry returns false', async () => {
  const base = gatewayFactsFor<'openaiEmbeddings'>();
  const { services } = createTestGatewayServices();
  const tried: string[] = [];

  const { host, controller, errors, flushBackground } = createTestHost();
  const downstream = base.defineStage({
    name: 'abort-on-first',
    request: { needs: { upstream: required<UpstreamSnapshot>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      },
    },
    async execute(facts) {
      tried.push(facts.upstream.id);
      if (facts.upstream.id === 'up_abort') controller.abort(new Error('client gone'));
      return {
        http: httpHead(400),
        outcome: { kind: 'error', source: 'upstream', error: 'bad request' },
      };
    },
  });

  const abortPipeline = base.compose('test.failover.abort', {
    entry: { candidates: required<readonly CandidateEntry[]>() },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [createFailoverStage<'openaiEmbeddings'>()],
    ending: downstream,
  });
  const callAbort = host.run(
    asEntry(abortPipeline),
    { candidates: [candidate('up_abort'), candidate('up_never')] },
    { services },
  );
  const resAbort = await callAbort;
  expect(tried).toEqual(['up_abort']);
  expect(resAbort.candidate.upstream.id).toBe('up_abort');
  host.discard(callAbort);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  const tried2: string[] = [];
  const { host: host2, errors: errors2, flushBackground: flush2 } = createTestHost();
  const downstream2 = base.defineStage({
    name: 'non-retryable',
    request: { needs: { upstream: required<UpstreamSnapshot>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      },
    },
    async execute(facts) {
      tried2.push(facts.upstream.id);
      return {
        http: httpHead(400),
        outcome: { kind: 'error', source: 'upstream', error: 'invalid' },
      };
    },
  });
  const noRetryPipeline = base.compose('test.failover.no-retry', {
    entry: { candidates: required<readonly CandidateEntry[]>() },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [createFailoverStage<'openaiEmbeddings'>({ shouldRetry: answer => answer.http?.status !== 400 })],
    ending: downstream2,
  });
  const callNoRetry = host2.run(
    asEntry(noRetryPipeline),
    { candidates: [candidate('up_first'), candidate('up_second')] },
    { services },
  );
  const resNoRetry = await callNoRetry;
  expect(tried2).toEqual(['up_first']);
  expect(resNoRetry.candidate.upstream.id).toBe('up_first');
  host2.discard(callNoRetry);
  host2.close();
  await flush2();
  expect(errors2).toEqual([]);
});
