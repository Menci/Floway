import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import { shapeGeminiGenerateContentNativeRequest } from '../../gemini-generate-content/lib/shaping.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamPayload } from '@floway-dev/upstream';

export const shapeGeminiGenerateContentCountTokensStage = gatewayOperationFacts<'geminiGenerateContentCountTokens'>().defineStage({
  name: 'shape:gemini-generate-content-count-tokens',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
      },
      provides: {
        payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
      },
    },
    response: {
      needs: {
        usageModelKey: optional<string>(),
      },
      consumes: ['usageModelKey'],
    },
  },
  execute: async (facts, scope) => {
    const shaped = shapeGeminiGenerateContentNativeRequest(facts.payload, facts.candidate);
    const back = await scope.next({ ...facts, payload: shaped });
    const { usageModelKey: _unusedModelKey, ...rest } = back;
    return rest;
  },
});
