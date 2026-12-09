import { applyRulesToAnthropicMessages } from '../../common/index.ts';
import { applyAnthropicRoleCompatibility } from '../lib/shape.ts';
import { defineStep, optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { UpstreamModel } from '@floway-dev/upstream';

export const shapeAnthropicMessagesEgressStage = defineStep({
  name: 'gateway:anthropic-messages:shape-egress',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
      payload: required<AnthropicMessagesPayload>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload>(),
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
