import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import { applyRulesToAnthropicMessages } from '../../common/index.ts';
import {
  applyAnthropicRoleCompatibility,
  disableReasoningOnForcedToolChoice,
  normalizeEmptyToolsToolChoice,
} from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModel } from '@floway-dev/upstream';

// Request-only payload shaping (stateless, infallible, no services or response transforms).
export const shapeAnthropicMessagesRequestStage = defineStep({
  name: 'gateway:anthropic-messages:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayloadEx>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayloadEx>(),
    },
  },
  execute: async (req, scope) => {
    const options = req.model.options;
    let payload = disableReasoningOnForcedToolChoice(req.payload, options);
    payload = normalizeEmptyToolsToolChoice(payload, options);
    payload = applyAnthropicRoleCompatibility(payload, options);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToAnthropicMessages(payload, req.candidate.rules);
    }
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
