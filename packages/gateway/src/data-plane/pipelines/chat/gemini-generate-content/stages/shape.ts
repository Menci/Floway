import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import { shapeGeminiGenerateContentNativeRequest } from '../lib/shaping.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamPayload } from '@floway-dev/upstream';

export const shapeGeminiGenerateContentStage = gatewayOperationFacts<'geminiGenerateContent'>().defineStage({
  name: 'shape:gemini-generate-content',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
      },
      provides: {
        payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const shaped = shapeGeminiGenerateContentNativeRequest(facts.payload, facts.candidate);
    return await scope.next({ ...facts, payload: shaped });
  },
});
