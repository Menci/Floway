import { applyRulesToOpenAIChatCompletions } from '../../common/index.ts';
import {
  applyOpenAIChatAssistantPrefill,
  applyOpenAIChatDisableThinkingStyle,
  applyOpenAIChatForceBreakPrefixCache,
  applyOpenAIChatJsonSchemaFallback,
  applyOpenAIChatMaxTokensParam,
  applyOpenAIChatMergeConsecutiveSameRole,
  applyOpenAIChatMinMaxTokens,
  applyOpenAIChatRoleCompatibility,
  applyOpenAIChatStrictFieldWhitelist,
  applyOpenAIChatToolResultMedia,
  shapeOpenAIChatCompletionsRequestPayload,
} from '../lib/shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModel } from '@floway-dev/upstream';

// Target-side request shaping: stateless, infallible, and `services`-free
// transforms driven by `stream_options.include_usage: true`,
// `model.options` (including post-rules protocol wire normalizers), and
// `candidate.rules`. Client-policy and semantic request transforms run before
// this stage; upstream wire quirks stay in the owning upstream package.
// Keep this boundary comment synchronized across all four chat
// `stages/shape-request.ts` and `target.ts` files (preserving protocol-specific
// differences) and review sibling chat targets together when changing it.
export const shapeOpenAIChatCompletionsRequestStage = defineStep({
  name: 'gateway:openai-chat-completions:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
    },
    provides: {
      payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
    },
  },
  execute: async (req, scope) => {
    const options = req.model.options;
    let payload = shapeOpenAIChatCompletionsRequestPayload(req.payload, options);
    payload = applyOpenAIChatForceBreakPrefixCache(payload, options);
    payload = applyOpenAIChatJsonSchemaFallback(payload, options);
    payload = applyOpenAIChatRoleCompatibility(payload, options);
    payload = applyOpenAIChatToolResultMedia(payload, options);
    payload = applyOpenAIChatAssistantPrefill(payload, options);
    payload = applyOpenAIChatMergeConsecutiveSameRole(payload, options);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToOpenAIChatCompletions(payload, req.candidate.rules);
    }
    payload = applyOpenAIChatMinMaxTokens(payload, options);
    payload = applyOpenAIChatDisableThinkingStyle(payload, options);
    payload = applyOpenAIChatMaxTokensParam(payload, options);
    payload = applyOpenAIChatStrictFieldWhitelist(payload, options);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
