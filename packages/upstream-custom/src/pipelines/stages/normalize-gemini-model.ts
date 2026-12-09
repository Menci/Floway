import { geminiModelIdOf } from '../../fetch.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { UpstreamModel } from '@floway-dev/upstream';

// Strips a single leading `models/` prefix before outbound URL formatting.
export const customNormalizeGeminiModelStage = defineStep({
  name: 'custom:normalize-gemini-model',
  request: {
    needs: { model: required<UpstreamModel>() },
    provides: { model: required<UpstreamModel>() },
  },
  execute: async (req, scope) => {
    const modelId = geminiModelIdOf(req.model.upstreamModelId);
    if (modelId === req.model.upstreamModelId) {
      return await scope.next(req);
    }
    const normalizedModel = { ...req.model, upstreamModelId: modelId };
    return await scope.next({ ...req, model: normalizedModel });
  },
});
