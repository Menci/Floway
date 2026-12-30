import { applyRulesToAnthropicMessages } from '../../common/index.ts';
import {
  applyAnthropicAssistantPrefill,
  applyAnthropicForceBreakPrefixCache,
  applyAnthropicMergeConsecutiveSameRole,
  applyAnthropicMinMaxTokens,
  applyAnthropicRoleCompatibility,
  normalizeEmptyToolsToolChoice,
} from '../lib/shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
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
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
  },
  execute: async (req, scope) => {
    const options = req.model.options;
    let payload = normalizeEmptyToolsToolChoice(req.payload, options);
    payload = applyAnthropicForceBreakPrefixCache(payload, options);
    payload = applyAnthropicRoleCompatibility(payload, options);
    payload = applyAnthropicAssistantPrefill(payload, options);
    payload = applyAnthropicMergeConsecutiveSameRole(payload, options);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToAnthropicMessages(payload, req.candidate.rules);
    }
    payload = applyAnthropicMinMaxTokens(payload, options);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
