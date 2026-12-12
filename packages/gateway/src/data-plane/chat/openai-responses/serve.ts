import { openaiResponsesAttempt } from './attempt.ts';
import { openaiResponsesCreatedAt, wrapOpenAIResponsesStatefulOutput } from './client-output.ts';
import { completeOpenAIResponsesCompaction } from './compaction-resource.ts';
import type { OpenAIResponsesAttemptResult } from './interceptors/types.ts';
import { syntheticEventsFromCompaction } from './items/output.ts';
import { prepareOpenAIResponsesServePlan } from './serve-prep.ts';
import { iterateCandidates } from '../../shared/iterate-candidates.ts';
import type { ChatGatewayCtx } from '../shared/gateway-ctx.ts';
import { serializeOpenAIResponsesStream, shouldSerializeStreamItems } from '../shared/stream-compatibility/index.ts';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import { collectOpenAIResponsesProtocolEventsToResult, type CanonicalOpenAIResponsesPayload, type ClientOpenAIResponsesCompaction, type OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { type ExecuteResult } from '@floway-dev/upstream';

interface OpenAIResponsesServeArgs {
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly ctx: ChatGatewayCtx;
  readonly headers: Headers;
}

export type PreparedOpenAIResponsesGenerate =
  | { readonly kind: 'failure'; readonly result: ExecuteResult<ProtocolFrame<OpenAIResponsesStreamEventEx>> }
  | { readonly kind: 'ready'; readonly execute: () => Promise<ExecuteResult<ProtocolFrame<OpenAIResponsesStreamEventEx>>> };

export const openaiResponsesServe = {
  prepareGenerate: async (args: OpenAIResponsesServeArgs): Promise<PreparedOpenAIResponsesGenerate> => {
    const { payload, ctx, headers } = args;
    const plan = await prepareOpenAIResponsesServePlan({ payload, ctx });
    if (plan.kind === 'failure') return { kind: 'failure', result: plan.result };
    // Iterate the affinity-selected candidates: success (SSE stream opened) is the
    // final answer; per-candidate failures fall through so a transient
    // 5xx/429/network does not become the request's verdict when another
    // candidate can serve. On exhaustion, the selected failure surfaces verbatim,
    // preferring the earliest retry hint.
    // Each attempt stamps its private prepared-payload clone with the
    // candidate's canonical model id.
    return {
      kind: 'ready',
      execute: async () => await iterateCandidates(
        plan.candidates,
        'openaiResponsesServe.generate',
        ctx,
        'chat',
        async candidate => {
          const result = await openaiResponsesAttempt.generate({
            payload: plan.affinitySelection.payloadFor(candidate),
            ctx,
            candidate,
            headers,
          });
          if (result.type !== 'events') return result;
          ctx.affinity.select(candidate);
          const enabled = shouldSerializeStreamItems(candidate.model.enabledFlags, 'openaiResponses', headers.get('user-agent'));
          return { ...result, events: serializeOpenAIResponsesStream(result.events, enabled) };
        },
      ),
    };
  },

  generate: async (args: OpenAIResponsesServeArgs): Promise<ExecuteResult<ProtocolFrame<OpenAIResponsesStreamEventEx>>> => {
    const prepared = await openaiResponsesServe.prepareGenerate(args);
    return prepared.kind === 'failure' ? prepared.result : await prepared.execute();
  },

  compact: async (args: OpenAIResponsesServeArgs): Promise<OpenAIResponsesAttemptResult<ClientOpenAIResponsesCompaction>> => {
    const { payload, ctx, headers } = args;
    // Compact accepts `previous_response_id` (the official endpoint documents
    // it). When present serve-prep expands it the same way generate does so
    // stored history is hydrated before candidate dispatch.
    //
    // For non-openai-responses targets the openai-responses-compact-shim picks
    // up the request inside the interceptor chain, flips action='compact' to
    // 'generate', and appends the summarization request after the ordinary
    // prompt prefix. A textless response warns and retries through the legacy
    // system-prompt shape before the result is re-tagged as compact.
    const plan = await prepareOpenAIResponsesServePlan({ payload, ctx });
    if (plan.kind === 'failure') return plan.result;
    const result = await iterateCandidates(
      plan.candidates,
      'openaiResponsesServe.compact',
      ctx,
      'chat',
      async candidate => {
        const result = await openaiResponsesAttempt.invoke({
          payload: plan.affinitySelection.payloadFor(candidate),
          action: 'compact',
          ctx,
          candidate,
          headers,
        });
        if (result.type === 'result') ctx.affinity.select(candidate);
        return result;
      },
    );
    if (result.type !== 'result') return result;

    const stored = wrapOpenAIResponsesStatefulOutput(syntheticEventsFromCompaction(result.result), ctx);
    const persisted = await collectOpenAIResponsesProtocolEventsToResult(stored);
    return {
      ...result,
      result: completeOpenAIResponsesCompaction(persisted, openaiResponsesCreatedAt(ctx)),
    };
  },
};
