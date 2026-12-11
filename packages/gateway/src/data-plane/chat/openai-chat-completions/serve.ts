import { analyzeOpenAIChatCompletionsAffinity } from './affinity/ingress.ts';
import { openaiChatCompletionsAttempt, openaiChatCompletionsTarget } from './attempt.ts';
import { renderOpenAIChatCompletionsFailure } from './errors.ts';
import { iterateCandidates } from '../../shared/iterate-candidates.ts';
import { enumerateModelCandidates } from '../../upstreams/resolution.ts';
import { selectAffinityCandidates } from '../shared/affinity/index.ts';
import { noViableCandidateFailure } from '../shared/errors.ts';
import type { ChatGatewayCtx } from '../shared/gateway-ctx.ts';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { ExecuteResult } from '@floway-dev/upstream';

export interface OpenAIChatCompletionsServeGenerateArgs {
  readonly payload: OpenAIChatCompletionsPayloadEx;
  readonly ctx: ChatGatewayCtx;
  readonly headers: Headers;
}

export type PreparedOpenAIChatCompletionsGenerate =
  | { readonly kind: 'failure'; readonly result: ExecuteResult<ProtocolFrame<OpenAIChatCompletionsStreamEvent>> }
  | { readonly kind: 'ready'; readonly execute: () => Promise<ExecuteResult<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>> };

export const openaiChatCompletionsServe = {
  prepareGenerate: async (args: OpenAIChatCompletionsServeGenerateArgs): Promise<PreparedOpenAIChatCompletionsGenerate> => {
    const { payload, ctx, headers } = args;
    const { candidates: enumerated, sawModel } = await enumerateModelCandidates({
      subject: ctx.user,
      upstreamIds: ctx.upstreamIds,
      randomizeUpstreams: ctx.randomizeUpstreams,
      model: payload.model,
      kind: 'chat',
      runtimeLocation: ctx.runtimeLocation,
    });
    const affinity = await analyzeOpenAIChatCompletionsAffinity(payload, ctx.affinity.codec);
    const viable = enumerated.filter(c => openaiChatCompletionsTarget.canServe(c.model.endpoints));
    const selection = selectAffinityCandidates(viable, affinity);
    if ('kind' in selection) return { kind: 'failure', result: renderOpenAIChatCompletionsFailure(selection) };
    if (selection.candidates.length === 0) return { kind: 'failure', result: renderOpenAIChatCompletionsFailure(noViableCandidateFailure(sawModel, payload.model)) };

    // Try each affinity-selected candidate in order. A successful attempt (SSE
    // stream opened) is the final answer; an api-error or internal-error
    // from one candidate falls through to the next so the gateway absorbs
    // transient 5xx/429/network failures. On exhaustion, the selected failure
    // is forwarded verbatim, preferring the earliest retry hint, so the client
    // still sees real upstream telemetry rather than a synthetic envelope. Each attempt
    // stamps its private payload clone with the candidate's canonical model id
    // so aliases and prefixed ids resolve without mutating the caller payload.
    return {
      kind: 'ready',
      execute: async () => await iterateCandidates(
        selection.candidates,
        'openaiChatCompletionsServe.generate',
        ctx,
        'chat',
        async candidate => {
          const result = await openaiChatCompletionsAttempt.generate({ payload: selection.payloadFor(candidate), ctx, candidate, headers });
          if (result.type === 'events') ctx.affinity.select(candidate);
          return result;
        },
      ),
    };
  },

  generate: async (args: OpenAIChatCompletionsServeGenerateArgs): Promise<ExecuteResult<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>> => {
    const prepared = await openaiChatCompletionsServe.prepareGenerate(args);
    return prepared.kind === 'failure' ? prepared.result : await prepared.execute();
  },
};
