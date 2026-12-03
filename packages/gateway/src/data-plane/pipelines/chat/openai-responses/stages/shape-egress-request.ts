import type { ModelCandidate } from '../../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type SelectedCandidate,
} from '../../../common/facts.ts';
import { shapeOpenAIResponsesEgressPayload } from '../lib/request-shaping.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export const shapeOpenAIResponsesEgressRequestStage = gatewayOperationFacts<'openaiResponses'>().defineStage({
  name: 'openai-responses:shape-egress-request',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
    },
    response: {
      needs: {
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        selectedCandidate: required<SelectedCandidate>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const shaped = shapeOpenAIResponsesEgressPayload(
      facts.payload,
      facts.candidate.model.enabledFlags,
      facts.candidate.rules,
    );
    const back = await scope.next({
      ...facts,
      payload: shaped,
    });
    return {
      ...back,
      selectedCandidate: {
        upstream: facts.candidate.upstream,
        model: facts.candidate.model,
        targetApi: 'openaiResponses',
        ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
      },
    };
  },
});
