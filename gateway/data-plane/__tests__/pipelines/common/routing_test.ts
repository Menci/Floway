import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCandidate,
  makeTestUpstreamModel,
  makeTestUpstreamRegistration,
  withUpstreamHandlers,
  withUpstreamRegistrations,
} from './test-fixtures.ts';
import { protocolError } from '../../../src/pipelines/common/lib/errors.ts';
import { inboundHttpResponseValue } from '../../../src/pipelines/common/lib/http-response.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../src/pipelines/common/lib/keepalive.ts';
import {
  openaiUnsupportedUpstreamError,
  wrapNonJsonApiError,
} from '../../../src/pipelines/common/lib/openai-errors.ts';
import { wrapSseStream } from '../../../src/pipelines/common/lib/sse-stream.ts';
import {
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  type GatewayRequest,
  type GatewayServices,
  type InboundHttpResponse,
} from '../../../src/pipelines/common/space.ts';
import { createDispatchUpstreamStage } from '../../../src/pipelines/common/stages/dispatch-upstream.ts';
import { createEncodeJsonHttpStage } from '../../../src/pipelines/common/stages/encode-http.ts';
import { createResolveCandidatesStage } from '../../../src/pipelines/common/stages/resolve-candidates.ts';
import { runFailoverStage } from '../../../src/pipelines/common/stages/run-failover.ts';
import {
  getCompiledDataPlane,
  resetCompiledDataPlaneForTesting,
} from '../../../src/pipelines/compiled.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineSpace,
  defineStep,
  defineTerminal,
  err,
  isStream,
  ok,
  optional,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { openaiErrorBody, sseCommentFrame, sseFrame, type HttpRequestBody } from '@floway-dev/protocols/common';
import { ProxyDialError } from '@floway-dev/proxy';
import { runStepStageContract } from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  UpstreamContractError,
  upstreamRegistry,
  upstreamSpace,
  type UpstreamModel,
  type ProtocolOpMap,
  type OperationResponse,
  type UpstreamRecord,
  type UpstreamSnapshot,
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
  optionOverrides: {},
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

afterEach(() => {
  vi.useRealTimers();
});

describe('common routing, failover, dispatch, and encoding stages', () => {
  it('resolveCandidates consumes modelId without loading proxy catalog and distinguishes 404 vs 400', async () => {
    const env = createTestPipelineEnv();
    const listProxiesSpy = vi.spyOn(env.repo.proxies, 'list');
    await saveUpstreamForTest(env.repo.upstreams, customRecord('up_1'));
    const stored = (await env.repo.upstreams.getById('up_1'))!;
    await env.repo.upstreams.publishModelsRefresh({
      id: 'up_1',
      version: stored.version,
      revision: MODEL_CATALOG_REVISION,
      fetchedAt: Date.now(),
      models: [
        { source: 'auto', model: makeTestUpstreamModel({ id: 'embed-1', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }) },
        { source: 'auto', model: makeTestUpstreamModel({ id: 'chat-1', kind: 'chat', endpoints: { openaiChatCompletions: {} } }) },
      ],
    });
    const refreshed = (await env.repo.upstreams.getById('up_1'))!;

    const space = defineSpace<
      { modelId: string; candidates: readonly GatewayModelCandidate[] },
      OperationResponse<'openaiChatCompletions'>,
      GatewayServices
    >();
    const stage = createResolveCandidatesStage({
      kind: 'chat',
      missingModelError: model => protocolError(404, openaiErrorBody(`missing:${model}`, 'invalid_request_error')),
      unsupportedModelError: model => protocolError(400, openaiErrorBody(`unsupported:${model}`, 'invalid_request_error')),
    });

    const missingResult = await runStepStageContract({
      space,
      stage,
      requestSpec: { modelId: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidates: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { modelId: 'unknown-model' },
      services: env.services,
      allowShortCircuit: true,
      next: async () => { throw new Error('should not call next'); },
    });
    expect(missingResult.response.response.ok).toBe(false);
    if (!missingResult.response.response.ok && missingResult.response.response.error.kind === 'protocol') {
      expect(missingResult.response.response.error.head).toEqual({ status: 404, headers: [] });
      expect(missingResult.response.response.error.error.error.message).toBe('missing:unknown-model');
    } else {
      throw new Error('expected protocol error');
    }

    const unsupportedResult = await runStepStageContract({
      space,
      stage,
      requestSpec: { modelId: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidates: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { modelId: 'embed-1' },
      services: env.services,
      allowShortCircuit: true,
      next: async () => { throw new Error('should not call next'); },
    });
    expect(unsupportedResult.response.response.ok).toBe(false);
    if (!unsupportedResult.response.response.ok && unsupportedResult.response.response.error.kind === 'protocol') {
      expect(unsupportedResult.response.response.error.head).toEqual({ status: 400, headers: [] });
      expect(unsupportedResult.response.response.error.error.error.message).toBe('unsupported:embed-1');
    } else {
      throw new Error('expected protocol error');
    }

    let sawModelIdInChild = true;
    const foundResult = await runStepStageContract({
      space,
      stage,
      requestSpec: { modelId: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidates: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { modelId: 'chat-1' },
      services: env.services,
      allowShortCircuit: true,
      next: async childReq => {
        sawModelIdInChild = 'modelId' in childReq;
        expect(childReq.candidates).toHaveLength(1);
        expect(childReq.candidates[0]!.upstream.version).toBe(refreshed.version);
        return {
          response: err({
            kind: 'raw' as const,
            head: { status: 503, headers: [] },
            body: { kind: 'none' as const },
          }),
        };
      },
    });
    expect(foundResult.response.response.ok).toBe(false);
    expect(sawModelIdInChild).toBe(false);
    expect(listProxiesSpy).not.toHaveBeenCalled();
  });

  it('runFailover enforces earliest Retry-After, provides candidate/upstream/model, and obeys the full Axis 3 failover/halt/abort matrix', async () => {
    const c1 = makeTestCandidate({ upstream: { id: 'up_1' }, rules: { reasoning: { effort: 'high' } } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2' } });
    const c3 = makeTestCandidate({ upstream: { id: 'up_3' } });

    const space = defineSpace<
      GatewayRequest & ProtocolOpMap['openaiChatCompletions']['request'],
      OperationResponse<'openaiChatCompletions'>,
      GatewayServices
    >();

    // 1. All fail at upstream -> earliest Retry-After (c2: 5s vs c1: 60s vs c3: none) wins
    // and stamps dump.error('upstream', 'up_2').
    const baseEnv = createTestPipelineEnv();
    await saveUpstreamForTest(baseEnv.repo.upstreams, customRecord('up_1'));
    await saveUpstreamForTest(baseEnv.repo.upstreams, customRecord('up_2'));
    await saveUpstreamForTest(baseEnv.repo.upstreams, customRecord('up_3'));
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const envWithDump = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    const observedRules: Array<unknown> = [];

    const allFail = await runStepStageContract({
      space,
      stage: runFailoverStage,
      requestSpec: { candidates: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2, c3] },
      services: envWithDump.services,
      allowShortCircuit: true,
      next: async (childReq, childScope) => {
        expect(childReq.candidate.upstream).toBe(childReq.upstream);
        expect(childReq.candidate.model).toBe(childReq.model);
        observedRules.push(childReq.candidate.rules);
        childScope.services.dump?.markUpstreamAttemptError(childReq.upstream.id);
        if (childReq.upstream.id === 'up_1') {
          return {
            response: err({
              kind: 'raw' as const,
              head: { status: 429, headers: [['retry-after', '60']] satisfies HttpHeaders },
              body: { kind: 'json' as const, value: { id: 'c1' } },
            }),
          };
        }
        if (childReq.upstream.id === 'up_2') {
          return {
            response: err({
              kind: 'raw' as const,
              head: { status: 429, headers: [['retry-after', '5']] satisfies HttpHeaders },
              body: { kind: 'json' as const, value: { id: 'c2' } },
            }),
          };
        }
        return {
          response: err({
            kind: 'raw' as const,
            head: { status: 503, headers: [] },
            body: { kind: 'json' as const, value: { id: 'c3' } },
          }),
        };
      },
    });
    expect(observedRules).toEqual([{ reasoning: { effort: 'high' } }, undefined, undefined]);
    expect(allFail.response.response.ok).toBe(false);
    if (!allFail.response.response.ok && allFail.response.response.error.kind === 'raw') {
      expect(allFail.response.response.error.head).toEqual({ status: 429, headers: [['retry-after', '5']] });
      expect(allFail.response.response.error.body).toEqual({ kind: 'json', value: { id: 'c2' } });
    } else {
      throw new Error('expected raw error winner');
    }
    await dump.writeCaptured({ status: 429, headers: [], rawCaptured: true, bytes: new Uint8Array(), payloadBytes: 0, streamError: null });
    expect(baseEnv.dumpStubs.stored[0]?.record.meta.error).toEqual({ kind: 'upstream' });
    expect(baseEnv.dumpStubs.stored[0]?.record.meta.upstream?.id).toBe('up_2');

    // 1b. Failed candidate followed by a winning success stamps the winning upstream and leaves dump error-free.
    const nativeWinBaseEnv = createTestPipelineEnv();
    await saveUpstreamForTest(nativeWinBaseEnv.repo.upstreams, customRecord('up_1'));
    await saveUpstreamForTest(nativeWinBaseEnv.repo.upstreams, customRecord('up_2'));
    const nativeWinDump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      { repo: nativeWinBaseEnv.repo, dumpStore: nativeWinBaseEnv.bindings.dumpStore, dumpBroker: nativeWinBaseEnv.bindings.dumpBroker },
    );
    const nativeWinEnv = createTestPipelineEnv({ repo: nativeWinBaseEnv.repo, dump: nativeWinDump });
    await runStepStageContract({
      space,
      stage: runFailoverStage,
      requestSpec: { candidates: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2] },
      services: nativeWinEnv.services,
      allowShortCircuit: true,
      next: async (childReq, childScope) => {
        if (childReq.upstream.id === 'up_1') {
          childScope.services.dump?.markUpstreamAttemptError(childReq.upstream.id);
          return {
            response: err({
              kind: 'raw' as const,
              head: { status: 429, headers: [] },
              body: { kind: 'json' as const, value: { id: 'c1' } },
            }),
          };
        }
        const stream = createStream(childScope, () => (async function* () {
          yield ok({ id: 'c2', object: 'chat.completion.chunk' as const, created: 0, model: 'm', choices: [] });
        })());
        return {
          response: operationOk({ status: 200, headers: [] }, stream),
        };
      },
      onResponse: async (res, host) => {
        if (res.response.ok && isStream(res.response.value.body)) {
          for await (const _item of host.open(res.response.value.body)) {
            // drain
          }
        }
      },
    });
    await nativeWinDump.writeCaptured({ status: 200, headers: [], rawCaptured: true, bytes: new Uint8Array(), payloadBytes: 0, streamError: null });
    expect(nativeWinBaseEnv.dumpStubs.stored[0]?.record.meta.error).toBeNull();
    expect(nativeWinBaseEnv.dumpStubs.stored[0]?.record.meta.upstream?.id).toBe('up_2');

    // 2. Gateway-stage protocol rejections below failover without markUpstreamAttemptError fail over and stamp 'gateway' on exhaustion.
    const preDialBaseEnv = createTestPipelineEnv();
    const preDialDump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      { repo: preDialBaseEnv.repo, dumpStore: preDialBaseEnv.bindings.dumpStore, dumpBroker: preDialBaseEnv.bindings.dumpBroker },
    );
    const preDialEnv = createTestPipelineEnv({ repo: preDialBaseEnv.repo, dump: preDialDump });
    const rejectedExhausted = await runStepStageContract({
      space,
      stage: runFailoverStage,
      requestSpec: { candidates: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2] },
      services: preDialEnv.services,
      allowShortCircuit: true,
      next: async childReq => ({
        response: protocolError(
          400,
          openaiErrorBody(`rejectedBy:${childReq.upstream.id}`, 'invalid_request_error'),
        ),
      }),
    });
    expect(rejectedExhausted.response.response.ok).toBe(false);
    if (!rejectedExhausted.response.response.ok && rejectedExhausted.response.response.error.kind === 'protocol') {
      expect(rejectedExhausted.response.response.error.head).toEqual({ status: 400, headers: [] });
      expect(rejectedExhausted.response.response.error.error.error.message).toBe('rejectedBy:up_2');
    } else {
      throw new Error('expected protocol error winner');
    }
    await preDialDump.writeCaptured({ status: 400, headers: [], rawCaptured: true, bytes: new Uint8Array(), payloadBytes: 0, streamError: null });
    expect(preDialBaseEnv.dumpStubs.stored[0]?.record.meta.error).toEqual({ kind: 'gateway' });

    // 3. Pre-head transport fails over; wins when no Retry-After HTTP winner and rethrows original error on exhaustion.
    const env = createTestPipelineEnv();
    const transportErr = new Error('tcp connection refused');
    const preHeadTransportVsNoRetryHttp = runStepStageContract({
      space,
      stage: runFailoverStage,
      requestSpec: { candidates: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2] },
      services: env.services,
      allowShortCircuit: true,
      next: async childReq => (
        childReq.upstream.id === 'up_1'
          ? {
              response: err({
                kind: 'raw' as const,
                head: { status: 503, headers: [] },
                body: { kind: 'json' as const, value: { id: 'c1' } },
              }),
            }
          : {
              response: err({ kind: 'transport' as const, error: transportErr }),
            }
      ),
    });
    await expect(preHeadTransportVsNoRetryHttp).rejects.toBe(transportErr);

    // 4. Pre-head transport loses to an earlier Retry-After HTTP winner.
    const retryAfterBeatsTransport = await runStepStageContract({
      space,
      stage: runFailoverStage,
      requestSpec: { candidates: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2] },
      services: env.services,
      allowShortCircuit: true,
      next: async childReq => (
        childReq.upstream.id === 'up_1'
          ? {
              response: err({
                kind: 'raw' as const,
                head: { status: 429, headers: [['retry-after', '10']] },
                body: { kind: 'json' as const, value: { id: 'c1' } },
              }),
            }
          : {
              response: err({ kind: 'transport' as const, error: transportErr }),
            }
      ),
    });
    expect(retryAfterBeatsTransport.response.response.ok).toBe(false);
    if (!retryAfterBeatsTransport.response.response.ok && retryAfterBeatsTransport.response.response.error.kind === 'raw') {
      expect(retryAfterBeatsTransport.response.response.error.head).toEqual({
        status: 429,
        headers: [['retry-after', '10']],
      });
    } else {
      throw new Error('expected raw retry-after winner');
    }

    // 5. Post-2xx transport HALTS failover immediately and rethrows original error.
    const midBodyErr = new Error('mid-body socket reset');
    const post2xxAttempted: string[] = [];
    await expect(runStepStageContract({
      space,
      stage: runFailoverStage,
      requestSpec: { candidates: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2] },
      services: env.services,
      allowShortCircuit: true,
      next: async childReq => {
        post2xxAttempted.push(childReq.upstream.id);
        return {
          response: err({
            kind: 'transport' as const,
            head: { status: 200, headers: [] },
            error: midBodyErr,
          }),
        };
      },
    })).rejects.toBe(midBodyErr);
    expect(post2xxAttempted).toEqual(['up_1']);

    // 6. Thrown ProxyDialError('config') and UpstreamContractError HALT failover immediately.
    for (const fatalError of [
      new ProxyDialError('bad proxy config', 'config'),
      new UpstreamContractError('unexpected non-SSE', { status: 200, contentType: 'text/html', bodySnippet: '<html/>' }),
    ]) {
      const fatalAttempted: string[] = [];
      await expect(runStepStageContract({
        space,
        stage: runFailoverStage,
        requestSpec: { candidates: required },
        responseSpec: GATEWAY_CORE_RESPONSE,
        childRequestSpec: { candidate: required, upstream: required, model: required },
        childResponseSpec: GATEWAY_CORE_RESPONSE,
        request: { candidates: [c1, c2] },
        services: env.services,
        allowShortCircuit: true,
        next: async childReq => {
          fatalAttempted.push(childReq.upstream.id);
          throw fatalError;
        },
      })).rejects.toBe(fatalError);
      expect(fatalAttempted).toEqual(['up_1']);
    }

    // 7. Caller abort stops immediately and returns value-based { kind: 'aborted' } without throwing.
    const abortController = new AbortController();
    const abortReason = new DOMException('client gone', 'AbortError');
    const abortAttempted: string[] = [];
    const midAbortResult = await runStepStageContract({
      space,
      stage: runFailoverStage,
      requestSpec: { candidates: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2] },
      services: env.services,
      signal: abortController.signal,
      allowShortCircuit: true,
      next: async childReq => {
        abortAttempted.push(childReq.upstream.id);
        abortController.abort(abortReason);
        return {
          response: err({
            kind: 'raw' as const,
            head: { status: 503, headers: [] },
            body: { kind: 'none' as const },
          }),
        };
      },
    });
    expect(abortAttempted).toEqual(['up_1']);
    expect(midAbortResult.response.response).toEqual(err({ kind: 'aborted', reason: abortReason }));

    const preAbortedController = new AbortController();
    preAbortedController.abort(abortReason);
    const preAbortResult = await runStepStageContract({
      space,
      stage: runFailoverStage,
      requestSpec: { candidates: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidate: required, upstream: required, model: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2] },
      services: env.services,
      signal: preAbortedController.signal,
      allowShortCircuit: true,
      next: async () => { throw new Error('must not attempt after pre-abort'); },
    });
    expect(preAbortResult.response.response).toEqual(err({ kind: 'aborted', reason: abortReason }));

    // 8. Unified runFailoverStage retries candidates while passing payload untouched and delivers streaming winners.
    let drainedEvents = 0;
    const retryAttempted: string[] = [];
    const sharedPayload = { messages: [{ role: 'user' as const, content: 'hello' }] };
    await runStepStageContract({
      space,
      stage: runFailoverStage,
      requestSpec: { candidates: required, payload: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidate: required, upstream: required, model: required, payload: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: {
        candidates: [c1, c2, c3],
        payload: sharedPayload,
      },
      services: env.services,
      allowShortCircuit: true,
      next: async (childReq, childScope) => {
        expect(childReq.candidate.upstream).toBe(childReq.upstream);
        expect(childReq.payload).toBe(sharedPayload);
        retryAttempted.push(childReq.upstream.id);
        if (childReq.upstream.id === 'up_1') {
          return {
            response: err({
              kind: 'raw' as const,
              head: { status: 502, headers: [] },
              body: { kind: 'none' as const },
            }),
          };
        }
        const stream = createStream(childScope, () => (async function* () {
          yield ok({ id: '1', object: 'chat.completion.chunk' as const, created: 0, model: 'm', choices: [] });
        })());
        return {
          response: operationOk({ status: 200, headers: [] }, stream),
        };
      },
      onResponse: async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (res.response.ok && isStream(res.response.value.body)) {
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok) drainedEvents += 1;
          }
        }
      },
    });
    expect(retryAttempted).toEqual(['up_1', 'up_2']);
    expect(drainedEvents).toBe(1);
  });

  it('runFailover attributes gateway-stage errors below failover to gateway and dispatch-upstream errors to upstream', async () => {
    const c1 = makeTestCandidate({ upstream: { id: 'up_1', kind: 'custom' } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2', kind: 'custom' } });

    const runScenario = async (options: {
      readonly candidates: readonly GatewayModelCandidate[];
      readonly gatewayErrorStatusByUpstream?: Readonly<Record<string, number>>;
      readonly dispatchErrorByUpstream?: Readonly<Record<string, { readonly status: number; readonly retryAfter?: string }>>;
    }) => {
      const baseEnv = createTestPipelineEnv();
      await saveUpstreamForTest(baseEnv.repo.upstreams, customRecord('up_1'));
      await saveUpstreamForTest(baseEnv.repo.upstreams, customRecord('up_2'));
      const dump = new DumpAccumulator(
        makeTestApiKey({ dumpRetentionSeconds: 3600 }),
        { method: 'POST', path: '/v1/embeddings', headers: [], bodyByteLength: 2, streamError: null },
        new Uint8Array([123, 125]),
        Date.now(),
        { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
      );
      const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });

      const pipeline = compile(compose({
        name: 'test:failover-error-attribution',
        spaces: [gatewaySpace, protocolOpSpaces.openaiEmbeddings],
        request: {
          candidates: required,
          'inbound.http.headers': required,
          payload: required,
        },
        response: OPERATION_RESPONSE,
        stages: [
          runFailoverStage,
          defineStep({
            name: 'test:gateway-gate',
            request: {
              needs: {
                candidate: required<GatewayModelCandidate>(),
                upstream: required<UpstreamSnapshot>(),
              },
              consumes: ['candidate'],
            },
            shortCircuit: {
              response: required<OperationResponse<'openaiEmbeddings'>['response']>(),
            },
            execute: async (req, scope) => {
              const { candidate: _c, ...rest } = req;
              const gatewayStatus = options.gatewayErrorStatusByUpstream?.[req.upstream.id];
              if (gatewayStatus !== undefined) {
                return {
                  response: protocolError(
                    gatewayStatus,
                    openaiErrorBody(`gateway rejected ${req.upstream.id}`, 'invalid_request_error'),
                  ),
                };
              }
              return await scope.next(rest);
            },
          }),
          createDispatchUpstreamStage('openaiEmbeddings', {
            unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiEmbeddings'),
          }),
        ],
      }));

      let resultStatus = 500;
      await withUpstreamHandlers({
        custom: {
          openaiEmbeddings: async req => {
            const cfg = options.dispatchErrorByUpstream?.[req.upstream.id] ?? { status: 503 };
            return {
              response: err({
                kind: 'raw' as const,
                head: {
                  status: cfg.status,
                  headers: cfg.retryAfter !== undefined ? [['retry-after', cfg.retryAfter]] : [],
                },
                body: { kind: 'json' as const, value: { upstream: req.upstream.id } },
              }),
            };
          },
        },
      }, async () => {
        const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
        const call = host.run(pipeline, {
          candidates: options.candidates,
          'inbound.http.headers': [],
          payload: { input: 'hi' },
        }, env.services);
        const res = await call;
        host.cancel(call);
        host.close();
        expect(res.response.ok).toBe(false);
        if (!res.response.ok && res.response.error.kind !== 'aborted' && res.response.error.head !== undefined) {
          resultStatus = res.response.error.head.status;
        }
      });

      await dump.writeCaptured({
        status: resultStatus,
        headers: [],
        rawCaptured: false,
        bytes: new Uint8Array(),
        payloadBytes: 0,
        streamError: null,
      });
      return baseEnv.dumpStubs.stored[0]!.record.meta;
    };

    // Gateway stage returns 400 or 500 without reaching dispatch-upstream -> 'gateway'.
    const gateway400 = await runScenario({ candidates: [c1], gatewayErrorStatusByUpstream: { up_1: 400 } });
    expect(gateway400.error).toEqual({ kind: 'gateway' });
    expect(gateway400.upstream).toBeNull();

    const gateway500 = await runScenario({ candidates: [c1], gatewayErrorStatusByUpstream: { up_1: 500 } });
    expect(gateway500.error).toEqual({ kind: 'gateway' });
    expect(gateway500.upstream).toBeNull();

    // dispatch-upstream returns an error -> 'upstream' attributed to that upstream.
    const upstream503 = await runScenario({ candidates: [c1], dispatchErrorByUpstream: { up_1: { status: 503 } } });
    expect(upstream503.error).toEqual({ kind: 'upstream' });
    expect(upstream503.upstream?.id).toBe('up_1');

    // Attempt 1 fails at dispatch-upstream (no Retry-After), Attempt 2 fails at gateway stage (wins as latest) -> 'gateway'.
    const upstreamThenGateway = await runScenario({
      candidates: [c1, c2],
      dispatchErrorByUpstream: { up_1: { status: 503 } },
      gatewayErrorStatusByUpstream: { up_2: 400 },
    });
    expect(upstreamThenGateway.error).toEqual({ kind: 'gateway' });
    expect(upstreamThenGateway.upstream).toBeNull();

    // Attempt 1 fails at dispatch-upstream with Retry-After (wins), Attempt 2 fails at gateway stage -> 'upstream' ('up_1').
    const retryAfterUpstreamThenGateway = await runScenario({
      candidates: [c1, c2],
      dispatchErrorByUpstream: { up_1: { status: 429, retryAfter: '5' } },
      gatewayErrorStatusByUpstream: { up_2: 400 },
    });
    expect(retryAfterUpstreamThenGateway.error).toEqual({ kind: 'upstream' });
    expect(retryAfterUpstreamThenGateway.upstream?.id).toBe('up_1');
  });

  it('dispatchUpstream routes single-branch across anthropicBeta, scalar json HTTP, and empty targets', async () => {
    const env = createTestPipelineEnv();
    const candidate = makeTestCandidate({ upstream: { id: 'up_custom', kind: 'custom' } });

    let receivedBeta: readonly string[] | undefined;

    const mockRegistration = makeTestUpstreamRegistration('custom', {
      anthropicMessagesCountTokens: compose({
        name: 'mock:count-tokens',
        spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
        request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
        response: OPERATION_RESPONSE,
        stages: [defineTerminal({
          name: 'mock:count-tokens',
          request: {
            anthropicBeta: required<readonly string[]>(),
          },
          response: {
            response: required<OperationResponse<'anthropicMessagesCountTokens'>['response']>(),
            'outbound.http.dialStartedAt': optional<number>(),
          },
          execute: async req => {
            receivedBeta = req.anthropicBeta;
            return {
              response: operationOk({ status: 200, headers: [] }, { input_tokens: 42 }),
              'outbound.http.dialStartedAt': 100,
            };
          },
        })],
      }),
      openaiCompletions: compose({
        name: 'mock:completions',
        spaces: [upstreamSpace, protocolOpSpaces.openaiCompletions],
        request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
        response: OPERATION_RESPONSE,
        stages: [defineTerminal({
          name: 'mock:completions',
          response: {
            response: required<OperationResponse<'openaiCompletions'>['response']>(),
            'outbound.http.dialStartedAt': optional<number>(),
          },
          execute: async () => ({
            response: operationOk(
              { status: 200, headers: [] },
              { id: 'cmpl_1', object: 'text_completion' as const, created: 1, model: 'gpt-5', choices: [] },
            ),
            'outbound.http.dialStartedAt': 200,
          }),
        })],
      }),
    });

    // 1. Anthropic count-tokens with flat anthropicBeta.
    const compiledAnthropicCore = withUpstreamRegistrations([mockRegistration], () => compile(compose({
      name: 'test:anthropic-core',
      spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: { ...GATEWAY_CORE_REQUEST, anthropicBeta: required },
      response: OPERATION_RESPONSE,
      stages: [
        defineStep({
          name: 'test:inject-target',
          request: {
            needs: { modelId: required<string>() },
            consumes: ['modelId'],
            provides: {
              upstream: required<UpstreamSnapshot>(),
              model: required<UpstreamModel>(),
            },
          },
          execute: async (req, scope) => {
            const { modelId: _m, ...rest } = req;
            return await scope.next({ ...rest, upstream: candidate.upstream, model: candidate.model });
          },
        }),
        createDispatchUpstreamStage('anthropicMessagesCountTokens', {
          unsupportedUpstreamError: upstreamKind =>
            protocolError(400, {
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: `Upstream kind '${upstreamKind}' does not support operation 'anthropicMessagesCountTokens'.`,
              },
            }),
        }),
      ],
    })));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(compiledAnthropicCore, {
      'inbound.http.headers': [['x-client', 'yes']],
      modelId: 'claude-3-7',
      payload: { max_tokens: 1, messages: [] },
      anthropicBeta: ['context-1m-2025-08-07'],
    }, env.services);
    const res = await call;
    host.cancel(call);
    host.close();

    expect(receivedBeta).toEqual(['context-1m-2025-08-07']);
    expect(res.response.ok).toBe(true);
    if (res.response.ok) {
      expect(res.response.value.head).toEqual({ status: 200, headers: [] });
      expect(res.response.value.body).toEqual({ input_tokens: 42 });
    }
    expect(res['outbound.http.dialStartedAt']).toBe(100);

    // 2. Flat openaiCompletions HTTP pipeline with encode-json-http.
    const compiledCompletionsHttp = withUpstreamRegistrations([mockRegistration], () => compile(compose({
      name: 'test:completions-http',
      spaces: [gatewaySpace, protocolOpSpaces.openaiCompletions],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [
        defineStep({
          name: 'test:completions-parse',
          request: {
            needs: {
              'inbound.http.url': required<string>(),
              'inbound.http.method': required<string>(),
              'inbound.http.body': required<HttpRequestBody>(),
            },
            consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
            provides: {
              modelId: required<string>(),
              payload: required<ProtocolOpMap['openaiCompletions']['request']['payload']>(),
            },
          },
          execute: async (req, scope) => {
            const { 'inbound.http.url': _u, 'inbound.http.method': _m, 'inbound.http.body': _b, ...rest } = req;
            return await scope.next({ ...rest, modelId: 'gpt-5', payload: { prompt: 'hi' } });
          },
        }),
        createEncodeJsonHttpStage({ wrapNonJson: wrapNonJsonApiError }),
        defineStep({
          name: 'test:completions-inject',
          request: {
            needs: { modelId: required<string>() },
            consumes: ['modelId'],
            provides: {
              upstream: required<UpstreamSnapshot>(),
              model: required<UpstreamModel>(),
            },
          },
          response: {
            needs: {
              response: required<OperationResponse<'openaiCompletions'>['response']>(),
              'outbound.http.dialStartedAt': optional<number>(),
            },
            consumes: ['outbound.http.dialStartedAt'],
          },
          execute: async (req, scope) => {
            const { modelId: _m, ...rest } = req;
            const out = await scope.next({ ...rest, upstream: candidate.upstream, model: candidate.model });
            const { 'outbound.http.dialStartedAt': _d, ...clean } = out;
            return clean;
          },
        }),
        createDispatchUpstreamStage('openaiCompletions', {
          unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiCompletions'),
        }),
      ],
    })));

    const completionsHost = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const completionsCall = completionsHost.run(compiledCompletionsHttp, {
      'inbound.http.url': 'https://localhost/v1/completions',
      'inbound.http.method': 'POST',
      'inbound.http.headers': [],
      'inbound.http.body': { kind: 'none' },
    }, env.services);
    const completionsRes = await completionsCall;
    completionsHost.cancel(completionsCall);
    completionsHost.close();

    expect(completionsRes['inbound.http.response'].head.status).toBe(200);
    expect(completionsRes['inbound.http.response'].body).toEqual({
      kind: 'json',
      value: { id: 'cmpl_1', object: 'text_completion', created: 1, model: 'gpt-5', choices: [] },
    });

    // 3. Empty upstreamRegistry fails loud at compile time; registered kinds lacking the op return protocol 400 in-place.
    const emptyDispatchPipeline = compose({
      name: 'test:empty-registry-dispatch',
      spaces: [gatewaySpace, protocolOpSpaces.openaiEmbeddings],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: OPERATION_RESPONSE,
      stages: [createDispatchUpstreamStage('openaiEmbeddings', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiEmbeddings'),
      })],
    });
    expect(() => withUpstreamRegistrations([], () => compile(emptyDispatchPipeline)))
      .toThrow('upstreamRegistry is empty when composing dispatch-upstream for "openaiEmbeddings"');

    const unsupportedOpPipeline = compose({
      name: 'test:unsupported-op-dispatch',
      spaces: [gatewaySpace, protocolOpSpaces.openaiEmbeddings],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: OPERATION_RESPONSE,
      stages: [createDispatchUpstreamStage('openaiEmbeddings', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiEmbeddings'),
      })],
    });
    const compiledUnsupportedOp = withUpstreamRegistrations([mockRegistration], () => compile(unsupportedOpPipeline));
    const emptyHost = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const emptyCall = emptyHost.run(compiledUnsupportedOp, {
      'inbound.http.headers': [],
      upstream: candidate.upstream,
      model: candidate.model,
      payload: { input: 'hi' },
    }, env.services);
    const emptyResult = await emptyCall;
    emptyHost.cancel(emptyCall);
    emptyHost.close();
    expect(emptyResult.response.ok).toBe(false);
    if (!emptyResult.response.ok) {
      expect(emptyResult.response.error.kind).toBe('protocol');
      if (emptyResult.response.error.kind === 'protocol') {
        expect(emptyResult.response.error.head).toEqual({ status: 400, headers: [] });
      }
    }
  });

  it('wrapSseStream emits keep-alive via fake timers and never emits onEof/onPanic when cancelled mid-pull', async () => {
    vi.useFakeTimers();
    const env = createTestPipelineEnv();
    let eofCalls = 0;
    let panicCalls = 0;

    const pipeline = compose({
      name: 'test:sse-dispose',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:sse-stream',
        services: service<GatewayServices>(),
        response: {
          'inbound.http.response': required<InboundHttpResponse['inbound.http.response']>(),
        },
        execute: async (_req, scope): Promise<InboundHttpResponse> => {
          const upstreamStream = createStream<ReturnType<typeof ok<string>>, typeof scope>(scope, producer => (async function* () {
            yield ok('hello');
            await new Promise<void>(resolve => {
              if (producer.signal.aborted) {
                resolve();
                return;
              }
              producer.signal.addEventListener('abort', () => resolve(), { once: true });
            });
          })());
          const wrapped = wrapSseStream(scope, upstreamStream, () => ({
            keepAliveFrame: sseCommentFrame('keepalive'),
            panicLogMessage: 'test panic',
            onEvent: value => [sseFrame(value)],
            onEof: () => {
              eofCalls += 1;
              return [sseFrame('[DONE]')];
            },
            onStreamError: () => [],
            onPanic: () => {
              panicCalls += 1;
              return [];
            },
          }));
          return {
            'inbound.http.response': inboundHttpResponseValue(
              { status: 200, headers: [['content-type', 'text/event-stream']] },
              { kind: 'sse', stream: wrapped },
            ),
          };
        },
      })],
    });

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(compile(pipeline), {
      'inbound.http.url': 'http://localhost/v1/chat/completions',
      'inbound.http.method': 'POST',
      'inbound.http.headers': [],
      'inbound.http.body': { kind: 'none' },
    }, env.services);
    const res = await call;
    const { body } = res['inbound.http.response'];
    if (body.kind !== 'sse') throw new Error('expected sse body');
    const reader = host.open(body.stream);

    const first = await reader.next();
    expect(first.done).toBe(false);
    if (!first.done && first.value.ok) {
      expect(first.value.value).toEqual(sseFrame('hello'));
    }

    // Advance fake timers past keep-alive interval while upstream is quiet.
    const keepAlivePromise = reader.next();
    await vi.advanceTimersByTimeAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
    const keepAliveStep = await keepAlivePromise;
    expect(keepAliveStep.done).toBe(false);
    if (!keepAliveStep.done && keepAliveStep.value.ok) {
      expect(keepAliveStep.value.value).toEqual(sseCommentFrame('keepalive'));
    }

    // Start another pull, cancel the call before discarding the reader, and verify no onEof/onPanic fires.
    const pendingPull = reader.next();
    host.cancel(call);
    reader.discard();
    await pendingPull.catch(() => {});

    host.close();

    expect(eofCalls).toBe(0);
    expect(panicCalls).toBe(0);
  });

  it('getCompiledDataPlane compiles all pipelines once, returns the cached singleton, and resets cleanly via resetCompiledDataPlaneForTesting', () => {
    createTestPipelineEnv();
    const listSpy = vi.spyOn(upstreamRegistry, 'list');
    try {
      const first = getCompiledDataPlane();
      const firstCompileListCalls = listSpy.mock.calls.length;
      expect(firstCompileListCalls).toBeGreaterThan(0);

      const second = getCompiledDataPlane();
      expect(second).toBe(first);
      expect(second.httpRoutes).toBe(first.httpRoutes);
      expect(second.subRequests).toBe(first.subRequests);
      expect(second.openaiResponsesWebSocket).toBe(first.openaiResponsesWebSocket);
      expect(second.openaiResponsesWebSocketTurn).toBe(first.openaiResponsesWebSocketTurn);
      expect(listSpy.mock.calls.length).toBe(firstCompileListCalls);

      resetCompiledDataPlaneForTesting();
      const third = getCompiledDataPlane();
      expect(third).not.toBe(first);
      expect(third.httpRoutes).not.toBe(first.httpRoutes);
      expect(listSpy.mock.calls.length).toBe(firstCompileListCalls * 2);

      const fourth = getCompiledDataPlane();
      expect(fourth).toBe(third);
      expect(listSpy.mock.calls.length).toBe(firstCompileListCalls * 2);
    } finally {
      listSpy.mockRestore();
    }
  });
});
