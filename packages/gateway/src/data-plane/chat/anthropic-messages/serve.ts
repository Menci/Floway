import { analyzeAnthropicMessagesAffinity } from './affinity/ingress.ts';
import { anthropicMessagesAttempt, anthropicMessagesGenerateTarget, anthropicMessagesCountTokensTarget } from './attempt.ts';
import { renderAnthropicMessagesFailure } from './errors.ts';
import { iterateCandidates } from '../../shared/iterate-candidates.ts';
import { enumerateModelCandidates } from '../../upstreams/resolution.ts';
import { selectAffinityCandidates } from '../shared/affinity/index.ts';
import { noViableCandidateFailure } from '../shared/errors.ts';
import type { ChatGatewayCtx } from '../shared/gateway-ctx.ts';
import { serializeAnthropicMessagesStream, shouldSerializeStreamItems } from '../shared/stream-compatibility/index.ts';
import { parseAnthropicBetaHeader, type AnthropicMessagesPayload, type AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import { type ExecuteResult, type PlainResult } from '@floway-dev/upstream';

export interface AnthropicMessagesServeGenerateArgs {
  readonly payload: AnthropicMessagesPayload;
  readonly ctx: ChatGatewayCtx;
  readonly headers: Headers;
}

export interface AnthropicMessagesServeCountTokensArgs {
  readonly payload: AnthropicMessagesPayload;
  readonly ctx: ChatGatewayCtx;
  readonly headers: Headers;
}

export type PreparedAnthropicMessagesGenerate =
  | { readonly kind: 'failure'; readonly result: ExecuteResult<ProtocolFrame<AnthropicMessagesStreamEventEx>> }
  | { readonly kind: 'ready'; readonly execute: () => Promise<ExecuteResult<ProtocolFrame<AnthropicMessagesStreamEventEx>>> };

export const anthropicMessagesServe = {
  prepareGenerate: async (args: AnthropicMessagesServeGenerateArgs): Promise<PreparedAnthropicMessagesGenerate> => {
    const { payload, ctx, headers } = args;
    const anthropicBeta = parseAnthropicBetaHeader(headers.get('anthropic-beta'));
    const { candidates: enumerated, sawModel } = await enumerateModelCandidates({
      subject: ctx.user,
      upstreamIds: ctx.upstreamIds,
      randomizeUpstreams: ctx.randomizeUpstreams,
      model: payload.model,
      kind: 'chat',
      runtimeLocation: ctx.runtimeLocation,
    });
    const affinity = await analyzeAnthropicMessagesAffinity(payload, ctx.affinity.codec);
    const viable = enumerated.filter(c => anthropicMessagesGenerateTarget.canServe(c.model.endpoints));
    const selection = selectAffinityCandidates(viable, affinity);
    if ('kind' in selection) return { kind: 'failure', result: renderAnthropicMessagesFailure(selection, 'generate') };
    if (selection.candidates.length === 0) return { kind: 'failure', result: renderAnthropicMessagesFailure(noViableCandidateFailure(sawModel, payload.model), 'generate') };

    // Try each affinity-selected candidate in order. A successful attempt (SSE
    // stream opened) is the final answer; an api-error or internal-error
    // from one candidate falls through to the next so the gateway absorbs
    // transient 5xx/429/network failures. On exhaustion, the selected failure
    // is forwarded verbatim, preferring the earliest retry hint. Each attempt
    // stamps its private payload clone with the candidate's canonical model id.
    return {
      kind: 'ready',
      execute: async () => await iterateCandidates(
        selection.candidates,
        'anthropicMessagesServe.generate',
        ctx,
        'chat',
        async candidate => {
          const result = await anthropicMessagesAttempt.generate({ payload: selection.payloadFor(candidate), ctx, candidate, headers, anthropicBeta });
          if (result.type !== 'events') return result;
          ctx.affinity.select(candidate);
          const enabled = shouldSerializeStreamItems(candidate.model.enabledFlags, 'anthropicMessages', headers.get('user-agent'));
          return { ...result, events: serializeAnthropicMessagesStream(result.events, enabled) };
        },
      ),
    };
  },

  generate: async (args: AnthropicMessagesServeGenerateArgs): Promise<ExecuteResult<ProtocolFrame<AnthropicMessagesStreamEventEx>>> => {
    const prepared = await anthropicMessagesServe.prepareGenerate(args);
    return prepared.kind === 'failure' ? prepared.result : await prepared.execute();
  },

  countTokens: async (args: AnthropicMessagesServeCountTokensArgs): Promise<ExecuteResult<ProtocolFrame<AnthropicMessagesStreamEventEx>> | PlainResult> => {
    const { payload, ctx, headers } = args;
    const anthropicBeta = parseAnthropicBetaHeader(headers.get('anthropic-beta'));
    const { candidates: enumerated, sawModel } = await enumerateModelCandidates({
      subject: ctx.user,
      upstreamIds: ctx.upstreamIds,
      randomizeUpstreams: ctx.randomizeUpstreams,
      model: payload.model,
      kind: 'chat',
      runtimeLocation: ctx.runtimeLocation,
    });
    const affinity = await analyzeAnthropicMessagesAffinity(payload, ctx.affinity.codec);
    const viable = enumerated.filter(c => anthropicMessagesCountTokensTarget.canServe(c.model.endpoints));
    const selection = selectAffinityCandidates(viable, affinity);
    if ('kind' in selection) return renderAnthropicMessagesFailure(selection, 'countTokens');
    if (selection.candidates.length === 0) return renderAnthropicMessagesFailure(noViableCandidateFailure(sawModel, payload.model), 'countTokens');

    return await iterateCandidates(
      selection.candidates,
      'anthropicMessagesServe.countTokens',
      ctx,
      'chat',
      candidate => anthropicMessagesAttempt.countTokens({ payload: selection.payloadFor(candidate), ctx, candidate, headers, anthropicBeta }),
    );
  },
};
