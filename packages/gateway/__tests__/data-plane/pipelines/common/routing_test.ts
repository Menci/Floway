import { describe, expect, it, vi } from 'vitest';

import {
  createTestPipelineEnv,
  makeTestCandidate,
  makeTestUpstreamModel,
} from './test-fixtures.ts';
import { defineAffinityRequest } from '../../../../src/data-plane/pipelines/chat/common/affinity.ts';
import { createResolveAffinityStage } from '../../../../src/data-plane/pipelines/chat/common/stages/resolve-affinity.ts';
import { gatewayCoreSpaces } from '../../../../src/data-plane/pipelines/common/space.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
} from '../../../../src/data-plane/pipelines/common/stages/dispatch-upstream.ts';
import { createResolveCandidatesStage } from '../../../../src/data-plane/pipelines/common/stages/resolve-candidates.ts';
import { createRunFailoverStage } from '../../../../src/data-plane/pipelines/common/stages/run-failover.ts';
import { MODEL_CATALOG_REVISION } from '../../../../src/repo/models-cache-contract.ts';
import { saveUpstreamForTest } from '../../../repo/upstreams.ts';
import {
  compile,
  createHostScope,
  createStream,
  err,
  isStream,
  ok,
  optional,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { runBranchStageContract, runStepStageContract } from '@floway-dev/test-utils';
import {
  jsonProtocolError,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const customRecord = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'p_never_loaded' }],
  modelPrefix: null,
  hue: 210,
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-test',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: false, authStyle: 'bearer' },
  },
  state: null,
});

describe('common routing stages (resolve-candidates, resolve-affinity, failover, dispatch-upstream)', () => {
  it('resolveCandidates queries gatewayRepo without loading proxy catalog and distinguishes 404 vs 400', async () => {
    const env = createTestPipelineEnv();
    const listProxiesSpy = vi.spyOn(env.repo.proxies, 'list');
    await saveUpstreamForTest(env.repo.upstreams, customRecord('up_1'));
    const stored = (await env.repo.upstreams.getById('up_1'))!;
    await env.repo.upstreams.publishModelsRefresh({
      id: 'up_1',
      version: stored.version,
      revision: MODEL_CATALOG_REVISION,
      fetchedAt: Date.now(),
      models: [{ source: 'auto', model: makeTestUpstreamModel({ id: 'embed-1', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }) }],
    });

    const space = gatewayCoreSpaces.openaiChatCompletions;
    const stage = createResolveCandidatesStage('openaiChatCompletions', {
      kind: 'chat',
      missingModelError: model => jsonProtocolError(404, { error: { message: `missing:${model}` } }, 'local'),
      unsupportedModelError: model => jsonProtocolError(400, { error: { message: `unsupported:${model}` } }, 'local'),
    });

    const missingResult = await runStepStageContract({
      space,
      stage,
      requestSpec: { modelId: required },
      responseSpec: { 'http.head': required, response: required },
      childRequestSpec: { modelId: required, candidates: required },
      childResponseSpec: { 'http.head': required, response: required },
      request: { modelId: 'unknown-model' },
      services: env.services,
      allowShortCircuit: true,
      next: async () => { throw new Error('should not call next'); },
    });
    expect(missingResult.response.response.ok).toBe(false);
    if (!missingResult.response.response.ok) {
      expect(missingResult.response.response.error.status).toBe(404);
    }

    const unsupportedResult = await runStepStageContract({
      space,
      stage,
      requestSpec: { modelId: required },
      responseSpec: { 'http.head': required, response: required },
      childRequestSpec: { modelId: required, candidates: required },
      childResponseSpec: { 'http.head': required, response: required },
      request: { modelId: 'embed-1' },
      services: env.services,
      allowShortCircuit: true,
      next: async () => { throw new Error('should not call next'); },
    });
    expect(unsupportedResult.response.response.ok).toBe(false);
    if (!unsupportedResult.response.response.ok) {
      expect(unsupportedResult.response.response.error.status).toBe(400);
    }

    expect(listProxiesSpy).not.toHaveBeenCalled();
  });

  it('resolveAffinity analyzes once per request and projects ordered AttemptTargets', async () => {
    const env = createTestPipelineEnv();
    const c1 = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'm1' } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2' }, model: { id: 'm2' } });
    let analyzeCalls = 0;

    const space = gatewayCoreSpaces.openaiChatCompletions;
    const stage = createResolveAffinityStage('openaiChatCompletions', {
      analyze: async payload => {
        analyzeCalls += 1;
        return defineAffinityRequest([], candidate => ({
          kind: 'accepted',
          degrades: candidate.upstream.id === 'up_1',
          preferred: candidate.upstream.id === 'up_2',
          materialize: () => ({ ...payload, model: `projected:${candidate.upstream.id}` }),
        }));
      },
      pickTargetApi: () => 'openaiChatCompletions',
      routingUnavailableError: message => jsonProtocolError(400, { error: { message } }, 'local'),
    });

    let seenTargets: unknown;
    await runStepStageContract({
      space,
      stage,
      requestSpec: { candidates: required, payload: required },
      responseSpec: { 'http.head': required, response: required },
      childRequestSpec: { payload: required, attemptTargets: required },
      childResponseSpec: { 'http.head': required, response: required },
      request: { candidates: [c1, c2], payload: { model: 'm', messages: [] } },
      services: env.services,
      allowShortCircuit: true,
      next: async childReq => {
        seenTargets = childReq.attemptTargets;
        return { 'http.head': null, response: err(jsonProtocolError(500, {}, 'upstream')) };
      },
    });

    expect(analyzeCalls).toBe(1);
    const targets = seenTargets as Array<{ candidate: { upstream: { id: string } }; payload: { model: string }; targetApi: string; affinityMatched: boolean }>;
    expect(targets.map(t => t.candidate.upstream.id)).toEqual(['up_2', 'up_1']);
    expect(targets[0]!.payload.model).toBe('projected:up_2');
    expect(targets[0]!.affinityMatched).toBe(true);
    expect(targets[1]!.affinityMatched).toBe(false);
    expect(targets[0]!.targetApi).toBe('openaiChatCompletions');
  });

  it('failover selects earliest Retry-After, discards losing child calls, and stops immediately on stream', async () => {
    const env = createTestPipelineEnv();
    const c1 = makeTestCandidate({ upstream: { id: 'up_1' } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2' } });
    const c3 = makeTestCandidate({ upstream: { id: 'up_3' } });

    const space = gatewayCoreSpaces.openaiChatCompletions;
    const failover = createRunFailoverStage('openaiChatCompletions');

    // Case 1: All fail with Retry-After -> earliest Retry-After (c2: 5s vs c1: 60s vs c3: none) wins.
    const allFail = await runStepStageContract({
      space,
      stage: failover,
      requestSpec: { candidates: required },
      responseSpec: { 'http.head': required, response: required },
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: { 'http.head': required, response: required },
      request: { candidates: [c1, c2, c3] },
      services: env.services,
      allowShortCircuit: true,
      next: async childReq => {
        if (childReq.upstream.id === 'up_1') {
          return {
            'http.head': { status: 429, headers: [['retry-after', '60']] satisfies HttpHeaders },
            response: err(jsonProtocolError(429, { id: 'c1' }, 'upstream', [['retry-after', '60']])),
          };
        }
        if (childReq.upstream.id === 'up_2') {
          return {
            'http.head': { status: 429, headers: [['retry-after', '5']] satisfies HttpHeaders },
            response: err(jsonProtocolError(429, { id: 'c2' }, 'upstream', [['retry-after', '5']])),
          };
        }
        return {
          'http.head': { status: 503, headers: [] },
          response: err(jsonProtocolError(503, { id: 'c3' }, 'upstream')),
        };
      },
    });
    expect(allFail.response.response.ok).toBe(false);
    if (!allFail.response.response.ok) {
      expect(allFail.response.response.error.body).toEqual({ kind: 'json', value: { id: 'c2' } });
    }

    // Case 2: c1 errors, c2 returns stream -> c3 is never attempted.
    const attempted: string[] = [];
    let drainedStreamEvents = 0;
    await runStepStageContract({
      space,
      stage: failover,
      requestSpec: { candidates: required },
      responseSpec: { 'http.head': required, response: required },
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: { 'http.head': required, response: required },
      request: { candidates: [c1, c2, c3] },
      services: env.services,
      allowShortCircuit: true,
      next: async (childReq, childScope) => {
        attempted.push(childReq.upstream.id);
        if (childReq.upstream.id === 'up_1') {
          return {
            'http.head': { status: 502, headers: [] },
            response: err(jsonProtocolError(502, { err: 'c1' }, 'upstream')),
          };
        }
        const stream = createStream(childScope, () => (async function* () {
          yield ok({ id: '1', object: 'chat.completion.chunk' as const, created: 0, model: 'm', choices: [] });
        })());
        return {
          'http.head': { status: 200, headers: [] },
          response: ok(stream),
        };
      },
      onResponse: async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (res.response.ok && isStream(res.response.value)) {
          for await (const item of host.open(res.response.value)) {
            if (item.ok) drainedStreamEvents += 1;
          }
        }
      },
    });
    expect(attempted).toEqual(['up_1', 'up_2']);
    expect(drainedStreamEvents).toBe(1);
  });

  it('dispatchUpstream routes through dynamic plugin targets and strips usageModelKey on non-billable ops', async () => {
    const env = createTestPipelineEnv();
    const candidate = makeTestCandidate({ upstream: { id: 'up_custom', kind: 'custom' } });

    const upstreamOpSpace = upstreamOpSpaces.anthropicMessagesCountTokens;
    const mockPlugin: UpstreamPlugin = {
      kind: 'custom',
      defaultFlags: {} as UpstreamPlugin['defaultFlags'],
      pipelines: {
        anthropicMessagesCountTokens: upstreamOpSpace.compose('mock:count-tokens', {
          request: UPSTREAM_PIPELINE_REQUEST,
          response: UPSTREAM_PIPELINE_RESPONSE,
          stages: [upstreamOpSpace.stage.terminal({
            name: 'mock:count-tokens',
            request: UPSTREAM_PIPELINE_REQUEST,
            response: UPSTREAM_PIPELINE_RESPONSE,
            execute: async () => ({
              'http.head': { status: 200, headers: [] },
              response: ok({ input_tokens: 42 }),
              usageModelKey: 'should-be-stripped',
            }),
          })],
        }),
      },
      getModels: async () => [],
      runScheduledTask: async () => {},
    };

    const targets = buildUpstreamTargetsForOp([mockPlugin], 'anthropicMessagesCountTokens');
    const gwSpace = gatewayCoreSpaces.anthropicMessagesCountTokens;
    const pipeline = gwSpace.compose('test:dispatch-upstream', {
      request: UPSTREAM_PIPELINE_REQUEST,
      response: { 'http.head': required, response: required },
      stages: [createDispatchUpstreamStage('anthropicMessagesCountTokens', { billable: false }).to(targets)],
    });

    const entry = compile(pipeline);
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(entry, {
      'inbound.headers': [],
      upstream: candidate.upstream,
      model: candidate.model,
      payload: { body: { model: 'm', max_tokens: 1, messages: [] }, anthropicBeta: [] },
    }, env.services);
    const res = await call;
    host.cancel(call);
    host.close();

    expect(res.response).toEqual(ok({ input_tokens: 42 }));
    expect('usageModelKey' in res).toBe(false);

    // Empty plugin map `{}` compiles and returns local 400 in-place.
    const emptyStage = createDispatchUpstreamStage('openaiEmbeddings', { billable: true });
    const emptyResult = await runBranchStageContract({
      space: gatewayCoreSpaces.openaiEmbeddings,
      stage: emptyStage,
      requestSpec: UPSTREAM_PIPELINE_REQUEST,
      responseSpec: { 'http.head': required, response: required, usageModelKey: optional },
      request: {
        'inbound.headers': [],
        upstream: candidate.upstream,
        model: candidate.model,
        payload: { model: 'm', input: 'hi' },
      },
      services: env.services,
      targets: {},
      allowShortCircuit: true,
    });
    expect(emptyResult.response.response.ok).toBe(false);
    if (!emptyResult.response.response.ok) {
      expect(emptyResult.response.response.error.source).toBe('local');
      expect(emptyResult.response.response.error.status).toBe(400);
    }
  });
});
