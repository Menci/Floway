import { applyRulesToAnthropicMessages } from '../../common/index.ts';
import {
  applyAnthropicRoleCompatibility,
  disableReasoningOnForcedToolChoice,
  normalizeEmptyToolsToolChoice,
} from '../lib/shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import { defineStep, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import type { UpstreamModel } from '@floway-dev/upstream';

// Target-side request shaping: stateless, infallible, and `services`-free
// transforms driven strictly by `model.options` and `candidate.rules`.
// Client-policy overrides (such as `overrideAnthropicMessagesCacheTtlStage`)
// run before this stage so `candidate.rules` finalize outbound request fields;
// upstream wire quirks stay in the owning upstream package.
// Keep this boundary comment synchronized across all four chat
// `stages/shape-request.ts` and `target.ts` files (preserving protocol-specific
// differences) and review sibling chat targets together when changing it.
export const shapeAnthropicMessagesRequestStage = defineStep({
  name: 'gateway:anthropic-messages:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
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
