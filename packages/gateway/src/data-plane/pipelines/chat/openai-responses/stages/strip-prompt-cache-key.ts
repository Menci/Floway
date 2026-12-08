import { gatewayCoreSpaces } from '../../../common/space.ts';
import { applyStripPromptCacheKey } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const stripPromptCacheKeyStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:strip-prompt-cache-key',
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
    const payload = applyStripPromptCacheKey(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
