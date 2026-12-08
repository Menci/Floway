import { gatewayCoreSpaces } from '../../../common/index.ts';
import { shapeAnthropicMessagesSharedPayload } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const shapeAnthropicMessagesBodyStage = gatewayCoreSpaces.anthropicMessages.stage.step({
  name: 'gateway:anthropic-messages:shape-body',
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
    const shaped = shapeAnthropicMessagesSharedPayload(
      req.payload,
      req.model.id,
      req.model.enabledFlags,
    );
    return await scope.next(shaped === req.payload ? req : { ...req, payload: shaped });
  },
});
