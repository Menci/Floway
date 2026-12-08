import { gatewayCoreSpaces } from '../../../common/index.ts';
import { applyRulesToAnthropicMessages } from '../../common/index.ts';
import { applyAnthropicRoleCompatibility } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const shapeAnthropicMessagesEgressStage = gatewayCoreSpaces.anthropicMessages.stage.step({
  name: 'gateway:anthropic-messages:shape-egress',
  request: {
    needs: {
      candidate: required,
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    let body = applyAnthropicRoleCompatibility(req.payload.body, req.model.enabledFlags);
    if (req.candidate.rules !== undefined) {
      body = applyRulesToAnthropicMessages(body, req.candidate.rules);
    }
    const payload = body === req.payload.body ? req.payload : { ...req.payload, body };
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
