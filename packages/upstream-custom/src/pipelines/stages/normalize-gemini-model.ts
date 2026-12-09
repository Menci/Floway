import { geminiModelIdOf } from '../../fetch.ts';
import { required, type Step } from '@floway-dev/pipeline';
import {
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

// Strips a single leading `models/` prefix before outbound URL formatting.
export const customNormalizeGeminiModelStage: Step<
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
> = upstreamBaseSpace.stage.step({
  name: 'custom:normalize-gemini-model',
  request: {
    needs: { model: required },
    provides: { model: required },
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
