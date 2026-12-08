import { gatewayCoreSpaces } from '../../../common/space.ts';
import { applyVendorDeepSeekNormalize } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const vendorDeepSeekNormalizeStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:normalize-vendor-deepseek',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyVendorDeepSeekNormalize(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
