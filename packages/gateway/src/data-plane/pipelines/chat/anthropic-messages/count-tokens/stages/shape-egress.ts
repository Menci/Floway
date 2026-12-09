import { gatewayCoreSpaces } from '../../../../common/index.ts';
import { applyRulesToAnthropicMessages } from '../../../common/index.ts';
import { applyAnthropicRoleCompatibility } from '../../lib/shape.ts';
import { optional, required } from '@floway-dev/pipeline';

export const shapeAnthropicMessagesCountTokensEgressStage = gatewayCoreSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'gateway:anthropic-messages-count-tokens:shape-egress',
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
