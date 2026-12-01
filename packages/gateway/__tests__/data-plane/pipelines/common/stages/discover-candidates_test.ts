import { expect, test, vi } from 'vitest';

import { gatewayFactsFor, type CandidateEntry } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createDiscoverCandidatesStage } from '../../../../../src/data-plane/pipelines/common/stages/discover-candidates.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost } from '../helpers.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { createResponseCanary } from '@floway-dev/test-utils';
import type { UpstreamModel, UpstreamOutcome } from '@floway-dev/upstream';

const samplePayload: OpenAIChatCompletionsPayloadEx = {
  model: 'gpt-5',
  messages: [{ role: 'user', content: 'hi' }],
};

const seedUpstreamWithModel = async (
  upstreams: UpstreamRepo,
  id: string,
  sortOrder: number,
  endpoints: UpstreamModel['endpoints'],
): Promise<void> => {
  await upstreams.insert({
    upstream: buildCustomUpstreamRecord({ id, sortOrder }),
    modelsWrite: {
      models: [{
        source: 'manual',
        model: {
          id: 'gpt-5',
          upstreamModelId: 'gpt-5',
          kind: 'chat',
          limits: {},
          endpoints,
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          enabledFlags: new Set(),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

test('discover-candidates filters by supports/incompatibility without triggering fetcher and preserves response canary', async () => {
  const fetcherFactory = vi.fn(async () => { throw new Error('fetcher must not be called during discovery'); });
  const { repo, services } = createTestGatewayServices({ fetcherFactory });

  await seedUpstreamWithModel(repo.upstreams, 'up_unsupported', 1, { anthropicMessages: {} });
  await seedUpstreamWithModel(repo.upstreams, 'up_incompatible', 2, { openaiChatCompletions: {} });
  await seedUpstreamWithModel(repo.upstreams, 'up_ok', 3, { openaiChatCompletions: {} });

  const base = gatewayFactsFor<'openaiChatCompletions'>().extend<object, { seen: readonly CandidateEntry[] }>();
  const canary = createResponseCanary(base);
  const discover = createDiscoverCandidatesStage<'openaiChatCompletions'>({
    kind: 'chat',
    supports: candidate => candidate.model.endpoints.openaiChatCompletions !== undefined,
    incompatibility: candidate => (candidate.upstream.id === 'up_incompatible' ? 'missing vision support' : null),
    onEmpty: () => ({
      http: null,
      outcome: { kind: 'error', source: 'local', error: 'not found' },
    }),
  });
  const terminal = canary.space.defineStage({
    name: 'capture-candidates',
    request: { needs: { candidates: required<readonly CandidateEntry[]>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        seen: required<readonly CandidateEntry[]>(),
      },
    },
    async execute(facts) {
      return {
        http: null,
        outcome: { kind: 'error', source: 'local', error: 'unused' },
        seen: facts.candidates,
      };
    },
  });

  const pipeline = canary.space.compose('test.discover', {
    entry: {
      requestedModel: required<string>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      seen: optional<readonly CandidateEntry[]>(),
    },
    stages: [canary.strip, discover, canary.inject],
    ending: terminal,
  });

  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(
    asEntry(pipeline),
    { requestedModel: 'gpt-5', payload: samplePayload },
    { services },
  );
  const result = await call;
  expect(result.seen?.map(c => c.upstream.id)).toEqual(['up_ok']);
  expect(fetcherFactory).not.toHaveBeenCalled();
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});

test('discover-candidates calls onEmpty with exists and incompatibilities when all candidates are filtered out or pinned outside apiKey scope', async () => {
  const { repo, services } = createTestGatewayServices({
    apiKey: buildTestApiKey({ upstreamIds: ['up_allowed'] }),
  });

  await seedUpstreamWithModel(repo.upstreams, 'up_allowed', 1, { openaiChatCompletions: {} });
  await seedUpstreamWithModel(repo.upstreams, 'up_other', 2, { openaiChatCompletions: {} });

  const emptyContexts: Array<{ exists: boolean; incompatibilities: readonly string[] }> = [];
  const base = gatewayFactsFor<'openaiChatCompletions'>();

  const discoverIncompat = createDiscoverCandidatesStage<'openaiChatCompletions'>({
    kind: 'chat',
    supports: () => true,
    incompatibility: () => 'reasoning unsupported',
    onEmpty: ctx => {
      emptyContexts.push({ exists: ctx.exists, incompatibilities: ctx.incompatibilities });
      return { http: null, outcome: { kind: 'error', source: 'local', error: ctx.incompatibilities[0] ?? 'none' } };
    },
  });
  const neverCalled = base.defineStage({
    name: 'never-called',
    request: { needs: {} },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute() { throw new Error('should short-circuit via onEmpty'); },
  });

  const { host, errors, flushBackground } = createTestHost();
  const incompatPipeline = base.compose('test.discover.incompat', {
    entry: {
      requestedModel: required<string>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    },
    stages: [discoverIncompat],
    ending: neverCalled,
  });
  const call1 = host.run(
    asEntry(incompatPipeline),
    { requestedModel: 'gpt-5', payload: samplePayload },
    { services },
  );
  const res1 = await call1;
  expect(res1.outcome).toEqual({ kind: 'error', source: 'local', error: 'reasoning unsupported' });
  expect(emptyContexts[0]).toEqual({ exists: true, incompatibilities: ['reasoning unsupported'] });
  host.discard(call1);

  const discoverPinned = createDiscoverCandidatesStage<'openaiChatCompletions'>({
    kind: 'chat',
    upstreamId: () => 'up_other',
    supports: () => true,
    onEmpty: ctx => {
      emptyContexts.push({ exists: ctx.exists, incompatibilities: ctx.incompatibilities });
      return { http: null, outcome: { kind: 'error', source: 'local', error: 'model not found' } };
    },
  });
  const pinnedPipeline = base.compose('test.discover.pinned', {
    entry: {
      requestedModel: required<string>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    },
    stages: [discoverPinned],
    ending: neverCalled,
  });
  const call2 = host.run(
    asEntry(pinnedPipeline),
    { requestedModel: 'gpt-5', payload: samplePayload },
    { services },
  );
  const res2 = await call2;
  expect(res2.outcome).toEqual({ kind: 'error', source: 'local', error: 'model not found' });
  expect(emptyContexts[1]).toEqual({ exists: false, incompatibilities: [] });
  host.discard(call2);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});
