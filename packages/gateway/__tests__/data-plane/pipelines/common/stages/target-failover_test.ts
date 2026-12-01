import { expect, test } from 'vitest';

import { gatewayFactsFor, type SelectedCandidate } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createTargetFailoverStage, type AttemptTarget } from '../../../../../src/data-plane/pipelines/common/stages/target-failover.ts';
import { createTestGatewayServices, createTestHost, httpHead } from '../helpers.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesCountTokensPayload } from '@floway-dev/protocols/anthropic-messages';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { UpstreamModelSnapshot, UpstreamOutcome, UpstreamSnapshot } from '@floway-dev/upstream';

const sampleTarget = (
  id: string,
  modelId = 'claude-sonnet-4',
): AttemptTarget<'anthropicMessagesCountTokens'> => ({
  upstream: stubUpstreamSnapshot({ id, kind: 'custom' }),
  model: stubUpstreamModelSnapshot({ id: modelId, upstreamModelId: modelId }),
  payload: { model: modelId, messages: [{ role: 'user', content: `for-${id}` }] },
});

test('target-failover forwards per-target payload, retains earliest Retry-After, honors abort-first, and preserves response canary', async () => {
  const base = gatewayFactsFor<'anthropicMessagesCountTokens'>().extend<{
    attemptTargets: readonly AttemptTarget<'anthropicMessagesCountTokens'>[];
  }>();
  const canary = createResponseCanary(base);
  const { services } = createTestGatewayServices();

  const seen: Array<{ upstream: string; payload: AnthropicMessagesCountTokensPayload }> = [];
  const downstream = canary.space.defineStage({
    name: 'test.target-downstream',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<AnthropicMessagesCountTokensPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
    },
    async execute(facts) {
      seen.push({ upstream: facts.upstream.id, payload: facts.payload });
      if (facts.upstream.id === 'up_1') {
        return { http: httpHead(429, [['retry-after', '10']]), outcome: { kind: 'error', source: 'upstream', error: 'busy-1' } };
      }
      if (facts.upstream.id === 'up_2') {
        return { http: httpHead(429, [['retry-after', '60']]), outcome: { kind: 'error', source: 'upstream', error: 'busy-2' } };
      }
      return { http: httpHead(200), outcome: { kind: 'result', result: { input_tokens: 42 } } };
    },
  });

  const pipeline = canary.space.compose('test.target-failover', {
    entry: { attemptTargets: required<readonly AttemptTarget<'anthropicMessagesCountTokens'>[]>() },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [
      canary.assert,
      createTargetFailoverStage<'anthropicMessagesCountTokens'>({ name: 'test.target-failover.stage' }),
      canary.inject,
    ],
    ending: downstream,
  });

  const { host, errors, flushBackground } = createTestHost();
  // Failover succeeds on third target with per-target payload
  const cOk = host.run(asEntry(pipeline), {
    attemptTargets: [sampleTarget('up_1'), sampleTarget('up_2'), sampleTarget('up_3')],
  }, { services });
  const aOk = await cOk;
  expect(seen.map(s => s.upstream)).toEqual(['up_1', 'up_2', 'up_3']);
  expect(seen[2]!.payload.messages[0]).toEqual({ role: 'user', content: 'for-up_3' });
  expect(aOk.outcome).toEqual({ kind: 'result', result: { input_tokens: 42 } });
  expect(aOk.candidate.upstream.id).toBe('up_3');
  host.discard(cOk);

  // All fail -> retains earliest Retry-After (`up_1`, 10s < 60s)
  seen.length = 0;
  const cFail = host.run(asEntry(pipeline), {
    attemptTargets: [sampleTarget('up_1'), sampleTarget('up_2')],
  }, { services });
  const aFail = await cFail;
  expect(aFail.outcome).toEqual({ kind: 'error', source: 'upstream', error: 'busy-1' });
  expect(aFail.candidate.upstream.id).toBe('up_1');
  host.discard(cFail);

  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  // Abort-first: aborting during up_1 stops failover before up_2 and returns up_1's aborted outcome
  const abortSeen: string[] = [];
  const abortHarness = createTestHost();
  const abortDownstream = base.defineStage({
    name: 'test.target-abort-downstream',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<AnthropicMessagesCountTokensPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
    },
    async execute(facts) {
      abortSeen.push(facts.upstream.id);
      if (facts.upstream.id === 'up_1') {
        abortHarness.controller.abort(new Error('client cancelled'));
        return { http: httpHead(503), outcome: { kind: 'error', source: 'upstream', error: 'aborted-1' } };
      }
      return { http: httpHead(200), outcome: { kind: 'result', result: { input_tokens: 99 } } };
    },
  });
  const abortPipeline = base.compose('test.target-failover.abort', {
    entry: { attemptTargets: required<readonly AttemptTarget<'anthropicMessagesCountTokens'>[]>() },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [createTargetFailoverStage<'anthropicMessagesCountTokens'>({ name: 'test.target-failover.abort.stage' })],
    ending: abortDownstream,
  });
  const cAbort = abortHarness.host.run(asEntry(abortPipeline), {
    attemptTargets: [sampleTarget('up_1'), sampleTarget('up_2')],
  }, { services });
  const aAbort = await cAbort;
  expect(abortSeen).toEqual(['up_1']);
  expect(aAbort.outcome).toEqual({ kind: 'error', source: 'upstream', error: 'aborted-1' });
  expect(aAbort.candidate.upstream.id).toBe('up_1');
  abortHarness.host.discard(cAbort);
  abortHarness.host.close();
  await abortHarness.flushBackground();
  expect(abortHarness.errors).toEqual([]);
});
