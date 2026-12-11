import { describe, expect, it } from 'vitest';

import {
  projectAnthropicMessagesAffinityIngress,
  unwrapAnthropicMessagesAffinity,
} from '../../../../../../src/data-plane/pipelines/chat/anthropic-messages/lib/affinity.ts';
import {
  affinityIdentity,
  defineAffinityAnalysis,
} from '../../../../../../src/data-plane/pipelines/chat/common/lib/affinity.ts';
import { affinityCodecFor } from '../../../../../../src/data-plane/pipelines/chat/common/lib/codecs.ts';
import { createProjectAffinityIngressStage } from '../../../../../../src/data-plane/pipelines/chat/common/stages/project-affinity-ingress.ts';
import { createUnwrapAffinityStage } from '../../../../../../src/data-plane/pipelines/chat/common/stages/unwrap-affinity.ts';
import {
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  protocolErrorResponse,
  runFailoverStage,
  type GatewayServices,
} from '../../../../../../src/data-plane/pipelines/common/index.ts';
import type { GatewayModelCandidate } from '../../../../../../src/data-plane/upstreams/resolution.ts';
import { DumpAccumulator } from '../../../../../../src/dump/accumulator.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCandidate,
} from '../../../common/test-fixtures.ts';
import {
  compile,
  compose,
  createHostScope,
  defineSpace,
  defineTerminal,
  err,
  ok,
  required,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import {
  OPAQUE_BLOB_AFFINITY,
  openaiErrorBody,
} from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { runStepStageContract } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  type OperationResponse,
  type ProtocolOpMap,
} from '@floway-dev/upstream';

describe('chat/common/stages/unwrap-and-project-affinity', () => {
  it('unwraps once per request, preserves and orders candidates by preference, and forwards annotated payload', async () => {
    const env = createTestPipelineEnv();
    const c1 = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'm1' }, rules: { verbosity: 'low' } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2' }, model: { id: 'm2' } });
    let unwrapCalls = 0;

    const stage = createUnwrapAffinityStage('openaiChatCompletions', {
      unwrap: async payload => {
        unwrapCalls += 1;
        return {
          payload: { ...payload, user: 'annotated' },
          analysis: defineAffinityAnalysis([], candidate => ({
            kind: 'accepted',
            degrades: candidate.upstream.id === 'up_1',
            preferred: candidate.upstream.id === 'up_2',
          })),
        };
      },
      routingUnavailableError: message => protocolErrorResponse(400, openaiErrorBody(message, 'invalid_request_error')),
    });

    let seenCandidates: readonly GatewayModelCandidate[] = [];
    let seenPayload: OpenAIChatCompletionsPayloadEx | undefined;
    await runStepStageContract({
      space: defineSpace<
        {
          candidates: readonly GatewayModelCandidate[];
        } & ProtocolOpMap['openaiChatCompletions']['request'],
        OperationResponse<'openaiChatCompletions'>,
        GatewayServices
      >(),
      stage,
      requestSpec: { candidates: required, payload: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidates: required, payload: required },
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: { candidates: [c1, c2], payload: { messages: [] } },
      services: env.services,
      allowShortCircuit: true,
      next: async childReq => {
        seenCandidates = childReq.candidates;
        seenPayload = childReq.payload;
        return protocolErrorResponse(500, openaiErrorBody('upstream failed', 'api_error'));
      },
    });

    expect(unwrapCalls).toBe(1);
    expect(seenCandidates.map(candidate => candidate.upstream.id)).toEqual(['up_2', 'up_1']);
    expect(seenPayload?.user).toBe('annotated');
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
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    const present = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'claude-1' } });
    const missing = makeTestCandidate({ upstream: { id: 'up_missing' }, model: { id: 'claude-2' } });
    const requiredIdentity = affinityIdentity(missing.upstream, missing.model);

    const stage = createUnwrapAffinityStage('anthropicMessages', {
      unwrap: payload => ({
        payload,
        analysis: defineAffinityAnalysis([requiredIdentity], () => ({ kind: 'rejected' })),
      }),
      routingUnavailableError: message => protocolErrorResponse(400, {
        type: 'error',
        error: { type: 'invalid_request_error', message },
      }),
    });

    const out = await runStepStageContract({
      space: defineSpace<
        {
          candidates: readonly GatewayModelCandidate[];
        } & ProtocolOpMap['anthropicMessages']['request'],
        OperationResponse<'anthropicMessages'>,
        GatewayServices
      >(),
      stage,
      requestSpec: { candidates: required, payload: required, anthropicBeta: required },
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: { candidates: required, payload: required, anthropicBeta: required },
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

  it('projects [OPAQUE_BLOB_AFFINITY] per attempt across runFailoverStage retries immutably and strips symbols', async () => {
    const env = createTestPipelineEnv();
    const c1 = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'claude-a', upstreamModelId: 'claude-a' } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2' }, model: { id: 'claude-b', upstreamModelId: 'claude-b' } });

    const wrappedSig = await affinityCodecFor(env.services).wrap(
      'raw-sig-from-c2',
      affinityIdentity(c2.upstream, c2.model),
      'anthropic-messages.thinking.signature',
    );

    const seenByAttempt: Array<{ readonly upstreamId: string; readonly payload: AnthropicMessagesPayloadEx }> = [];

    const pipeline = compile(compose({
      name: 'test:unwrap-failover-project-affinity',
      spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
      request: { candidates: required, payload: required, anthropicBeta: required },
      response: GATEWAY_CORE_RESPONSE,
      stages: [
        createUnwrapAffinityStage('anthropicMessages', {
          unwrap: (payload, scope) => unwrapAnthropicMessagesAffinity(payload, affinityCodecFor(scope.services)),
          routingUnavailableError: message => protocolErrorResponse(400, {
            type: 'error',
            error: { type: 'invalid_request_error', message },
          }),
        }),
        runFailoverStage,
        createProjectAffinityIngressStage('anthropicMessages', {
          project: projectAnthropicMessagesAffinityIngress,
        }),
        defineTerminal({
          name: 'test:capture-attempt',
          request: {
            upstream: required<GatewayModelCandidate['upstream']>(),
            payload: required<AnthropicMessagesPayloadEx>(),
          },
          response: {
            'outbound.http.head': required<OperationResponse<'anthropicMessages'>['outbound.http.head']>(),
            response: required<OperationResponse<'anthropicMessages'>['response']>(),
          },
          execute: async req => {
            seenByAttempt.push({ upstreamId: req.upstream.id, payload: req.payload });
            return {
              'outbound.http.head': ok({ status: 502, headers: [] }),
              response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
            };
          },
        }),
      ],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(
      pipeline,
      {
        candidates: [c1, c2],
        anthropicBeta: [],
        payload: {
          max_tokens: 16,
          messages: [
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'hmm', signature: wrappedSig },
                { type: 'text', text: 'answer' },
              ],
            },
            { role: 'user', content: 'next' },
          ],
        },
      },
      env.services,
    );
    await call;
    host.cancel(call);
    host.close();

    // c2 is preferred first (matching affinity), then falls back to c1 (incompatible).
    expect(seenByAttempt.map(entry => entry.upstreamId)).toEqual(['up_2', 'up_1']);

    // Attempt 1 (compatible c2): restores raw signature and strips [OPAQUE_BLOB_AFFINITY].
    const c2Assistant = seenByAttempt[0]!.payload.messages[0]!;
    expect(c2Assistant.role).toBe('assistant');
    if (c2Assistant.role === 'assistant' && Array.isArray(c2Assistant.content)) {
      expect(c2Assistant.content[0]).toEqual({ type: 'thinking', thinking: 'hmm', signature: 'raw-sig-from-c2' });
      expect(OPAQUE_BLOB_AFFINITY in c2Assistant.content[0]!).toBe(false);
    }

    // Attempt 2 (incompatible c1): original annotated payload remained intact so incompatible thinking block is dropped cleanly.
    const c1Assistant = seenByAttempt[1]!.payload.messages[0]!;
    expect(c1Assistant.role).toBe('assistant');
    if (c1Assistant.role === 'assistant' && Array.isArray(c1Assistant.content)) {
      expect(c1Assistant.content).toEqual([{ type: 'text', text: 'answer' }]);
    }
  });
});
