import { describe, expect, test } from 'vitest';

import type { ModelCandidate } from '../../../../../src/data-plane/models/resolution.ts';
import {
  gatewayOperationFacts,
  type SelectedCandidate,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import { createFailoverStage } from '../../../../../src/data-plane/pipelines/common/stages/failover.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import {
  asEntry,
  createHostScope,
  optional,
  required,
  type ProducerScope,
} from '@floway-dev/pipeline';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

const testAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_failover_test',
    userId: 1,
    name: 'failover-test',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: false },
};

const makeServices = (): GatewayServices => createGatewayServices({
  auth: testAuth,
  repo: new InMemoryRepo(),
  runtimeLocation: 'TEST',
  plugins: new Map(),
  serverSecret: '00'.repeat(32),
});

const candidate = (id: string): ModelCandidate => ({
  upstream: stubUpstreamSnapshot({ id, name: id, kind: 'custom' }),
  model: stubUpstreamModel({ id: 'gpt-5', upstreamModelId: 'gpt-5' }),
});

const buildEntry = (
  attempt: (
    cand: ModelCandidate,
    scope: ProducerScope<GatewayServices>,
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiEmbeddings'>;
    readonly selectedCandidate?: SelectedCandidate;
  }>,
) => {
  const space = gatewayOperationFacts<'openaiEmbeddings'>();
  const ending = space.defineStage({
    name: 'attempt',
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
    },
    execute: async (facts, scope) => await attempt(facts.candidate, scope),
  });

  return asEntry(space.compose('test:failover', {
    entry: {
      requestedModel: required<string>(),
      candidates: required<readonly ModelCandidate[]>(),
      sawModel: required<boolean>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
    },
    stages: [createFailoverStage<'openaiEmbeddings'>()],
    ending,
  }));
};

describe('createFailoverStage', () => {
  test('returns a local error when candidates are empty', async () => {
    const entry = buildEntry(async () => { throw new Error('should not be called'); });
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => undefined });
    const call = host.run(
      entry,
      {
        requestedModel: 'missing-model',
        candidates: [],
        sawModel: false,
        payload: { model: 'missing-model', input: 'hi' },
      },
      { services: makeServices() },
    );
    const result = await call;

    expect(result.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 404 },
    });
    expect(result.selectedCandidate).toBeUndefined();
    host.discard(call);
    host.close();
  });

  test('retries pre-stream error (including 400), aborts losing attempt, and returns winning candidate', async () => {
    const abortedIds: string[] = [];
    const tried: string[] = [];

    const entry = buildEntry(async (cand, scope) => {
      tried.push(cand.upstream.id);
      scope.signal.addEventListener('abort', () => {
        abortedIds.push(cand.upstream.id);
      });
      if (cand.upstream.id === 'up_first') {
        return {
          http: { status: 400, headers: [], body: null, startedAt: 1 },
          outcome: { kind: 'error', error: { source: 'upstream', status: 400, body: { error: { message: 'unsupported' } } } },
        };
      }
      return {
        http: { status: 200, headers: [], body: null, startedAt: 2 },
        outcome: { kind: 'result', value: { data: [] } },
      };
    });

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => undefined });
    const call = host.run(
      entry,
      {
        requestedModel: 'gpt-5',
        candidates: [candidate('up_first'), candidate('up_second')],
        sawModel: true,
        payload: { model: 'gpt-5', input: 'hi' },
      },
      { services: makeServices() },
    );
    const result = await call;

    expect(tried).toEqual(['up_first', 'up_second']);
    expect(abortedIds).toEqual(['up_first']);
    expect(result.outcome).toEqual({ kind: 'result', value: { data: [] } });
    expect(result.selectedCandidate?.upstream.id).toBe('up_second');
    host.discard(call);
    host.close();
  });

  test('retains the earliest retry-after failure when all candidates fail', async () => {
    const entry = buildEntry(async cand => {
      if (cand.upstream.id === 'up_slow') {
        return {
          http: { status: 429, headers: [['retry-after', '120']], body: null, startedAt: 1 },
          outcome: { kind: 'error', error: { source: 'upstream', status: 429, body: 'slow' } },
        };
      }
      if (cand.upstream.id === 'up_soon') {
        return {
          http: { status: 429, headers: [['retry-after', '5']], body: null, startedAt: 2 },
          outcome: { kind: 'error', error: { source: 'upstream', status: 429, body: 'soon' } },
        };
      }
      return {
        http: { status: 503, headers: [], body: null, startedAt: 3 },
        outcome: { kind: 'error', error: { source: 'upstream', status: 503, body: 'no-header' } },
      };
    });

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => undefined });
    const call = host.run(
      entry,
      {
        requestedModel: 'gpt-5',
        candidates: [candidate('up_slow'), candidate('up_soon'), candidate('up_other')],
        sawModel: true,
        payload: { model: 'gpt-5', input: 'hi' },
      },
      { services: makeServices() },
    );
    const result = await call;

    expect(result.outcome).toMatchObject({
      kind: 'error',
      error: { status: 429, body: 'soon' },
    });
    expect(result.selectedCandidate?.upstream.id).toBe('up_soon');
    host.discard(call);
    host.close();
  });

  test('returns local 499 immediately if aborted before attempting any candidate', async () => {
    const tried: string[] = [];
    const entry = buildEntry(async cand => {
      tried.push(cand.upstream.id);
      return {
        http: { status: 200, headers: [], body: null, startedAt: 1 },
        outcome: { kind: 'result', value: { data: [] } },
      };
    });

    const controller = new AbortController();
    controller.abort(new Error('client cancelled'));
    const host = createHostScope({ signal: controller.signal, waitUntil: () => undefined });
    const call = host.run(
      entry,
      {
        requestedModel: 'gpt-5',
        candidates: [candidate('up_1')],
        sawModel: true,
        payload: { model: 'gpt-5', input: 'hi' },
      },
      { services: makeServices() },
    );
    const result = await call;

    expect(tried).toEqual([]);
    expect(result.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 499 },
    });
    host.discard(call);
    host.close();
  });
});
