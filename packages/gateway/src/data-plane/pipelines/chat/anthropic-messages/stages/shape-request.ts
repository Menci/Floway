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

// Target-side request shaping: stateless, infallible, and `services`-free
// transforms driven strictly by `model.enabledFlags` and `candidate.rules`.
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
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToAnthropicMessages(payload, req.candidate.rules);
    }
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
