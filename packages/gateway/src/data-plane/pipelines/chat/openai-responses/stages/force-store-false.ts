import { gatewayCoreSpaces } from '../../../common/space.ts';
import { required } from '@floway-dev/pipeline';
import { hasFlag } from '@floway-dev/upstream';

export const forceStoreFalseStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:force-store-false',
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
    if (!hasFlag(req.model, 'openai-responses-store-false')) return await scope.next(req);
    if (req.payload.store === false) return await scope.next(req);
    return await scope.next({
      ...req,
      payload: { ...req.payload, store: false },
    });
  },
});
