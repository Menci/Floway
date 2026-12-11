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

// Request-only payload shaping (stateless, infallible, no services or response transforms).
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
