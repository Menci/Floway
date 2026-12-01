import { openaiChatCompletionsTargetPicker } from './dispatch-body.ts';
import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import { selectAffinityCandidates } from '../../common/lib/affinity.ts';
import { openaiChatCompletionsServeFailureError } from '../../common/lib/protocol-errors.ts';
import { analyzeOpenAIChatCompletionsAffinity } from '../lib/affinity.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export const openaiChatCompletionsAffinityIngressStage = gatewayOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'affinity-ingress:openai-chat-completions',
  through: {
    request: {
      needs: {
        candidates: required<readonly ModelCandidate[]>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      provides: {
        candidates: required<readonly ModelCandidate[]>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    },
  },
  execute: async (facts, scope) => {
    const viable = facts.candidates.filter(candidate =>
      openaiChatCompletionsTargetPicker.canServe(candidate.model.endpoints));
    const affinity = await analyzeOpenAIChatCompletionsAffinity(facts.payload, scope.services.affinityCodec);
    const selection = selectAffinityCandidates(viable, affinity);
    if ('kind' in selection) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: openaiChatCompletionsServeFailureError(selection),
        },
      };
    }

    return await scope.next({
      ...facts,
      candidates: selection.candidates,
    });
  },
});
