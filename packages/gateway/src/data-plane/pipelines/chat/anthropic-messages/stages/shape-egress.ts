import { gatewayCoreSpaces } from '../../../common/index.ts';
import { applyRulesToAnthropicMessages } from '../../common/index.ts';
import { applyAnthropicRoleCompatibility } from '../lib/shape.ts';
import { optional, required } from '@floway-dev/pipeline';

export const shapeAnthropicMessagesEgressStage = gatewayCoreSpaces.anthropicMessages.stage.step({
  name: 'gateway:anthropic-messages:shape-egress',
  request: {
    needs: {
      model: required,
      aliasRules: optional,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    let payload = applyAnthropicRoleCompatibility(req.payload, req.model.enabledFlags);
    if (req.aliasRules !== undefined) {
      payload = applyRulesToAnthropicMessages(payload, req.aliasRules);
    }
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
