import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import { applyRulesToGeminiGenerateContent } from '../../common/index.ts';
import {
  disableGeminiGenerateContentReasoningOnForcedToolChoice,
  normalizeGeminiGenerateContentEmptyToolsToolChoice,
} from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamModel } from '@floway-dev/upstream';

// Request-only payload shaping (stateless, infallible, no services or response transforms).
export const shapeGeminiGenerateContentRequestStage = defineStep({
  name: 'gateway:gemini-generate-content:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<GeminiGenerateContentPayloadEx>(),
    },
    provides: {
      payload: required<GeminiGenerateContentPayloadEx>(),
    },
  },
  execute: async (req, scope) => {
    const options = req.model.options;
    let payload = disableGeminiGenerateContentReasoningOnForcedToolChoice(req.payload, options);
    payload = normalizeGeminiGenerateContentEmptyToolsToolChoice(payload, options);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToGeminiGenerateContent(payload, req.candidate.rules);
    }
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
