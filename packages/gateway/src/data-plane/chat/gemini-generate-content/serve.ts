import { analyzeGeminiGenerateContentAffinity } from './affinity/ingress.ts';
import { geminiGenerateContentAttempt, geminiGenerateContentCountTokensTarget, geminiGenerateContentGenerateTarget } from './attempt.ts';
import { normalizeGeminiGenerateContentFailure, renderGeminiGenerateContentFailure } from './errors.ts';
import { iterateCandidates } from '../../shared/iterate-candidates.ts';
import { enumerateModelCandidates } from '../../upstreams/resolution.ts';
import { selectAffinityCandidates } from '../shared/affinity/index.ts';
import { noViableCandidateFailure } from '../shared/errors.ts';
import type { ChatGatewayCtx } from '../shared/gateway-ctx.ts';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload, GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type { ExecuteResult, PlainResult } from '@floway-dev/upstream';

export interface GeminiGenerateContentServeGenerateArgs {
  readonly payload: GeminiGenerateContentPayload;
  readonly ctx: ChatGatewayCtx;
  // Per-request model id (Gemini generateContent carries it in the URL path, not the body),
  // resolved by the HTTP entry and threaded through here so candidate
  // enumeration and failure rendering all see the same value.
  readonly model: string;
  readonly headers: Headers;
}

export interface GeminiGenerateContentServeCountTokensArgs {
  readonly payload: GeminiGenerateContentPayload;
  readonly ctx: ChatGatewayCtx;
  readonly model: string;
  readonly headers: Headers;
}

export type PreparedGeminiGenerateContentGenerate =
  | { readonly kind: 'failure'; readonly result: ExecuteResult<ProtocolFrame<GeminiGenerateContentStreamEvent>> }
  | { readonly kind: 'ready'; readonly execute: () => Promise<ExecuteResult<ProtocolFrame<GeminiGenerateContentStreamEvent>>> };

export const geminiGenerateContentServe = {
  prepareGenerate: async (args: GeminiGenerateContentServeGenerateArgs): Promise<PreparedGeminiGenerateContentGenerate> => {
    const { payload, ctx, model, headers } = args;
    const { candidates: enumerated, sawModel } = await enumerateModelCandidates({
      subject: ctx.user,
      upstreamIds: ctx.upstreamIds,
      randomizeUpstreams: ctx.randomizeUpstreams,
      model,
      kind: 'chat',
      runtimeLocation: ctx.runtimeLocation,
    });
    const affinity = await analyzeGeminiGenerateContentAffinity(payload, ctx.affinity.codec);
    const viable = enumerated.filter(c => geminiGenerateContentGenerateTarget.canServe(c.model.endpoints));
    const selection = selectAffinityCandidates(viable, affinity);
    if ('kind' in selection) return { kind: 'failure', result: renderGeminiGenerateContentFailure(selection, 'generate') };
    if (selection.candidates.length === 0) return { kind: 'failure', result: renderGeminiGenerateContentFailure(noViableCandidateFailure(sawModel, model), 'generate') };

    // Gemini generateContent carries the requested model in its URL, so affinity preparation
    // owns each candidate payload while dispatch uses the candidate's canonical model.
    return {
      kind: 'ready',
      execute: async () => {
        const result = await iterateCandidates(
          selection.candidates,
          'geminiGenerateContentServe.generate',
          ctx,
          'chat',
          async candidate => {
            const attempt = await geminiGenerateContentAttempt.generate({ payload: selection.payloadFor(candidate), ctx, candidate, headers });
            if (attempt.type === 'events') ctx.affinity.select(candidate);
            return attempt;
          },
        );
        return result.type === 'events' ? result : normalizeGeminiGenerateContentFailure(result);
      },
    };
  },

  generate: async (args: GeminiGenerateContentServeGenerateArgs): Promise<ExecuteResult<ProtocolFrame<GeminiGenerateContentStreamEvent>>> => {
    const prepared = await geminiGenerateContentServe.prepareGenerate(args);
    return prepared.kind === 'failure' ? prepared.result : await prepared.execute();
  },

  countTokens: async (args: GeminiGenerateContentServeCountTokensArgs): Promise<ExecuteResult<ProtocolFrame<GeminiGenerateContentStreamEvent>> | PlainResult> => {
    const { payload, ctx, model, headers } = args;
    const { candidates: enumerated, sawModel } = await enumerateModelCandidates({
      subject: ctx.user,
      upstreamIds: ctx.upstreamIds,
      randomizeUpstreams: ctx.randomizeUpstreams,
      model,
      kind: 'chat',
      runtimeLocation: ctx.runtimeLocation,
    });
    const affinity = await analyzeGeminiGenerateContentAffinity(payload, ctx.affinity.codec);
    const viable = enumerated.filter(c => geminiGenerateContentCountTokensTarget.canServe(c.model.endpoints));
    const selection = selectAffinityCandidates(viable, affinity);
    if ('kind' in selection) return renderGeminiGenerateContentFailure(selection, 'countTokens');
    if (selection.candidates.length === 0) return renderGeminiGenerateContentFailure(noViableCandidateFailure(sawModel, model), 'countTokens');

    return await iterateCandidates(
      selection.candidates,
      'geminiGenerateContentServe.countTokens',
      ctx,
      'chat',
      candidate => geminiGenerateContentAttempt.countTokens({ payload: selection.payloadFor(candidate), ctx, candidate, headers }),
    );
  },
};
