import { geminiModelIdOf } from '../../../../fetch.ts';
import { optional, required } from '@floway-dev/pipeline';
import { upstreamOpSpaces } from '@floway-dev/upstream';

export const stampGeminiUsageModelKeyStage = upstreamOpSpaces.geminiGenerateContent.stage.step({
  name: 'custom:gemini-generate-content:stamp-usage-model-key',
  request: {
    needs: { model: required },
  },
  response: {
    needs: { response: required },
    provides: { usageModelKey: optional },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const modelId = geminiModelIdOf(req.model.upstreamModelId);
    if (!res.response.ok || modelId === req.model.upstreamModelId) return res;
    return { ...res, usageModelKey: modelId };
  },
});
