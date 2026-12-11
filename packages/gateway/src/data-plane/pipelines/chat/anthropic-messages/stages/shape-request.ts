import { applyRulesToAnthropicMessages } from '../../common/index.ts';
import {
  applyAnthropicRoleCompatibility,
  disableReasoningOnForcedToolChoice,
  normalizeEmptyToolsToolChoice,
} from '../lib/shape.ts';
import { defineStep, optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { UpstreamModel } from '@floway-dev/upstream';

// Request-only payload shaping (stateless, infallible, no services or response transforms).
export const shapeAnthropicMessagesRequestStage = defineStep({
  name: 'gateway:anthropic-messages:shape-request',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
      payload: required<AnthropicMessagesPayloadEx>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayloadEx>(),
    },
  },
  execute: async (req, scope) => {
    const flags = req.model.enabledFlags;
    let payload = disableReasoningOnForcedToolChoice(req.payload, flags);
    payload = normalizeEmptyToolsToolChoice(payload, flags);
    payload = applyAnthropicRoleCompatibility(payload, flags);
    if (req.aliasRules !== undefined) {
      payload = applyRulesToAnthropicMessages(payload, req.aliasRules);
    }
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
