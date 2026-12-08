import { gatewayCoreSpaces } from '../../../../common/index.ts';
import { applyRulesToAnthropicMessages } from '../../../common/index.ts';
import { applyAnthropicRoleCompatibility } from '../../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const shapeAnthropicMessagesCountTokensEgressStage = gatewayCoreSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'gateway:anthropic-messages-count-tokens:shape-egress',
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
