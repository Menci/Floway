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
import type { UpstreamModel } from '@floway-dev/upstream';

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
    const options = req.model.options;
    let payload = shapeOpenAIChatCompletionsRequestPayload(req.payload, options);
    payload = applyOpenAIChatRoleCompatibility(payload, options);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToOpenAIChatCompletions(payload, req.candidate.rules);
    }
    switch (options.vendorDialect) {
    case 'deepseek': payload = normalizeVendorDeepSeekOutbound(payload); break;
    case 'qwen': payload = normalizeVendorQwenOutbound(payload); break;
    case 'mistral': payload = normalizeVendorMistralOutbound(payload); break;
    case 'standard': break;
    }
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
