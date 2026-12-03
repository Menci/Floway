import type { ModelCandidate } from '../../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type SelectedCandidate,
} from '../../../common/facts.ts';
import { shapeOpenAIResponsesEgressPayload } from '../../openai-responses/lib/request-shaping.ts';
import { optional, required } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';

export const shapeOpenAIResponsesCompactEgressRequestStage = gatewayOperationFacts<'openaiResponsesCompact'>().defineStage({
  name: 'openai-responses-compact:shape-egress-request',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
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
      facts.payload as CanonicalOpenAIResponsesPayload,
      facts.candidate.model.enabledFlags,
      facts.candidate.rules,
    );
    // Native `/responses/compact` rejects `store` (gateway-only snapshot hint)
    // and ignores `stream`.
    const { stream: _stream, store: _store, ...compactPayload } = shaped;
    const back = await scope.next({
      ...facts,
      payload: compactPayload,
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
