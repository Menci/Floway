import { gatewayCoreSpaces } from '../../../common/index.ts';
import { shapeAnthropicMessagesSharedPayload } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const shapeAnthropicMessagesBodyStage = gatewayCoreSpaces.anthropicMessages.stage.step({
  name: 'gateway:anthropic-messages:shape-body',
  request: {
    needs: {
      model: required,
      payload: required,
      anthropicBeta: required,
    },
    provides: {
      payload: required,
      anthropicBeta: required,
    },
  },
  execute: async (req, scope) => {
    const shaped = shapeAnthropicMessagesSharedPayload(
      req.payload,
      req.anthropicBeta,
      req.model.enabledFlags,
    );
    if (shaped.payload === req.payload && shaped.anthropicBeta === req.anthropicBeta) {
      return await scope.next(req);
    }
    return await scope.next({
      ...req,
      payload: shaped.payload,
      anthropicBeta: shaped.anthropicBeta,
    });
  },
});
