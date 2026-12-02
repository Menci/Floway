import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  SelectedCandidate,
} from '../../../common/facts.ts';
import { analyzeAnthropicMessagesAffinity } from '../../anthropic-messages/lib/affinity.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamOutcome,
} from '@floway-dev/upstream';

export const enterAnthropicMessagesCountTokensBodyStage = chatOperationFacts<'anthropicMessagesCountTokens'>().defineStage({
  name: 'anthropic-messages-count-tokens:enter-body',
  request: {
    needs: {
      candidate: required<ModelCandidate>(),
      payload: required<AnthropicMessagesRequestPayload>(),
    },
  },
  into: {
    body: {
      target: chatOperationFacts<'anthropicMessagesCountTokens'>(),
      request: {
        provides: {
          payload: required<AnthropicMessagesRequestPayload>(),
          targetApi: optional<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
      },
    },
  },
  execute: async (facts, scope) => {
    const affinity = await analyzeAnthropicMessagesAffinity(facts.payload.body, scope.services.affinityCodec);
    const evaluation = affinity.evaluateCandidate(facts.candidate);
    if (evaluation.kind !== 'accepted') {
      throw new Error(`Anthropic Messages count_tokens affinity rejected selected candidate: ${evaluation.kind}`);
    }
    return await scope.into.body({
      ...facts,
      payload: {
        ...facts.payload,
        body: evaluation.materialize(),
      },
    });
  },
});
