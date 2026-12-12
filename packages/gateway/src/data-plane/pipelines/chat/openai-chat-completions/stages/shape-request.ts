import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import { applyRulesToOpenAIChatCompletions } from '../../common/index.ts';
import {
  applyOpenAIChatRoleCompatibility,
  normalizeVendorDeepSeekOutbound,
  normalizeVendorMistralOutbound,
  normalizeVendorQwenOutbound,
  shapeOpenAIChatCompletionsRequestPayload,
} from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { hasFlag, type UpstreamModel } from '@floway-dev/upstream';

// Target-side request shaping: stateless, infallible, and `services`-free
// transforms driven by `model.enabledFlags` (including DeepSeek/Qwen/Mistral
// outbound normalizers) and `candidate.rules`. Client-policy and semantic
// request transforms run before this stage so `candidate.rules` finalize
// outbound request fields; upstream wire quirks stay in the owning upstream
// package.
// Keep this boundary comment synchronized across all four chat
// `stages/shape-request.ts` and `target.ts` files (preserving protocol-specific
// differences) and review sibling chat targets together when changing it.
export const shapeOpenAIChatCompletionsRequestStage = defineStep({
  name: 'gateway:openai-chat-completions:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    provides: {
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
  },
  execute: async (req, scope) => {
    const flags = req.model.enabledFlags;
    let payload = shapeOpenAIChatCompletionsRequestPayload(req.payload, flags);
    payload = applyOpenAIChatRoleCompatibility(payload, flags);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToOpenAIChatCompletions(payload, req.candidate.rules);
    }
    if (hasFlag(flags, 'vendor-deepseek')) payload = normalizeVendorDeepSeekOutbound(payload);
    if (hasFlag(flags, 'vendor-qwen')) payload = normalizeVendorQwenOutbound(payload);
    if (hasFlag(flags, 'vendor-mistral')) payload = normalizeVendorMistralOutbound(payload);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
