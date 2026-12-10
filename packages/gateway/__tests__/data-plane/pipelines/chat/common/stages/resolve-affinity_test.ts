import { describe, expect, it } from 'vitest';

import {
  affinityIdentity,
  defineAffinityRequest,
} from '../../../../../../src/data-plane/pipelines/chat/common/lib/affinity.ts';
import { createResolveAffinityStage } from '../../../../../../src/data-plane/pipelines/chat/common/stages/resolve-affinity.ts';
import {
  GATEWAY_CORE_RESPONSE,
  protocolErrorResponse,
  type AttemptTarget,
  type GatewayCoreResponse,
  type GatewayServices,
} from '../../../../../../src/data-plane/pipelines/common/index.ts';
import type { GatewayModelCandidate } from '../../../../../../src/data-plane/upstreams/resolution.ts';
import { DumpAccumulator } from '../../../../../../src/dump/accumulator.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCandidate,
} from '../../../common/test-fixtures.ts';
import { defineSpace, ok, required } from '@floway-dev/pipeline';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { runStepStageContract } from '@floway-dev/test-utils';
import type { UpstreamOpMap } from '@floway-dev/upstream';

describe('chat/common/stages/resolve-affinity', () => {
  it('analyzes once per request, orders candidates, consumes candidates, and emits shrunk AttemptTargets', async () => {
    const env = createTestPipelineEnv();
    const c1 = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'm1' }, rules: { verbosity: 'low' } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2' }, model: { id: 'm2' } });
    let analyzeCalls = 0;

    const stage = createResolveAffinityStage('openaiChatCompletions', {
      analyze: async payload => {
        analyzeCalls += 1;
        return defineAffinityRequest([], candidate => ({
          kind: 'accepted',
          degrades: candidate.upstream.id === 'up_1',
          preferred: candidate.upstream.id === 'up_2',
          materialize: () => ({
            ...payload,
            user: `projected:${candidate.upstream.id}`,
          }),
        }));
      },
      routingUnavailableError: message => protocolErrorResponse(400, openaiErrorBody(message, 'invalid_request_error')),
    });

    let seenTargets: readonly AttemptTarget<OpenAIChatCompletionsPayloadEx>[] = [];
    let sawCandidatesInChild = true;
    await runStepStageContract({
      space: defineSpace<
        {
          candidates: readonly GatewayModelCandidate[];
          attemptTargets: readonly AttemptTarget<OpenAIChatCompletionsPayloadEx>[];
        } & UpstreamOpMap['openaiChatCompletions']['request'],
        GatewayCoreResponse<'openaiChatCompletions'>,
        GatewayServices
      >(),
      stage,
      requestSpec: { candidates: required, payload: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { payload: required, attemptTargets: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2], payload: { messages: [] } },
      services: env.services,
      allowShortCircuit: true,
      next: async childReq => {
        sawCandidatesInChild = 'candidates' in childReq;
        seenTargets = childReq.attemptTargets;
        return protocolErrorResponse(500, openaiErrorBody('upstream failed', 'api_error'));
      },
    });

    expect(analyzeCalls).toBe(1);
    expect(sawCandidatesInChild).toBe(false);
    expect(seenTargets.map(target => target.candidate.upstream.id)).toEqual(['up_2', 'up_1']);
    expect(seenTargets[0]!.payload?.user).toBe('projected:up_2');
    expect(seenTargets[1]!.payload?.user).toBe('projected:up_1');
    for (const target of seenTargets) {
      expect(Object.keys(target).sort()).toEqual(['candidate', 'payload']);
    }
  });

  it('short-circuits with routingUnavailableError and records gateway dump error when required target is unavailable', async () => {
    const bg: Promise<unknown>[] = [];
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/messages', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      p => { bg.push(p); },
      false,
      undefined,
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    const present = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'claude-1' } });
    const missing = makeTestCandidate({ upstream: { id: 'up_missing' }, model: { id: 'claude-2' } });
    const requiredIdentity = affinityIdentity(missing.upstream, missing.model);

    const stage = createResolveAffinityStage('anthropicMessages', {
      analyze: () => defineAffinityRequest([requiredIdentity], () => ({ kind: 'rejected' })),
      routingUnavailableError: message => protocolErrorResponse(400, {
        type: 'error',
        error: { type: 'invalid_request_error', message },
      }),
    });

    const out = await runStepStageContract({
      space: defineSpace<
        {
          candidates: readonly GatewayModelCandidate[];
          attemptTargets: readonly AttemptTarget<UpstreamOpMap['anthropicMessages']['request']['payload']>[];
        } & UpstreamOpMap['anthropicMessages']['request'],
        GatewayCoreResponse<'anthropicMessages'>,
        GatewayServices
      >(),
      stage,
      requestSpec: { candidates: required, payload: required, anthropicBeta: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { payload: required, attemptTargets: required, anthropicBeta: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: {
        candidates: [present],
        payload: { max_tokens: 16, messages: [] },
        anthropicBeta: ['context-1m-2025-08-07'],
      },
      services: env.services,
      allowShortCircuit: true,
      next: async () => {
        throw new Error('next must not be called on routing-unavailable short-circuit');
      },
    });

    expect(out.response['outbound.http.head']).toEqual(ok({ status: 400, headers: [] }));
    expect(out.response.response.ok).toBe(false);
    if (!out.response.response.ok && out.response.response.error.kind === 'protocol') {
      expect(out.response.response.error.error.error.message).toContain('up_missing/claude-2');
    } else {
      throw new Error('expected protocol 400 response');
    }

    await dump.writeCaptured({
      status: 400,
      headers: [],
      rawCaptured: true,
      bytes: new Uint8Array(),
      payloadBytes: 0,
      streamError: null,
    });
    await Promise.all(bg);
    expect(baseEnv.dumpStubs.stored[0]?.record.meta.error).toEqual({ kind: 'gateway' });
  });
});
