import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import { applyRulesToGeminiGenerateContent } from '../../common/index.ts';
import {
  disableGeminiGenerateContentReasoningOnForcedToolChoice,
  normalizeGeminiGenerateContentEmptyToolsToolChoice,
} from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamModel } from '@floway-dev/upstream';

// Target-side request shaping: stateless, infallible, and `services`-free
// transforms driven strictly by `model.enabledFlags` and `candidate.rules`.
// Client-policy and semantic request transforms run before this stage so
// `candidate.rules` finalize outbound request fields; upstream wire quirks stay
// in the owning upstream package.
// Keep this boundary comment synchronized across all four chat
// `stages/shape-request.ts` and `target.ts` files (preserving protocol-specific
// differences) and review sibling chat targets together when changing it.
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
    const flags = req.model.enabledFlags;
    let payload = disableGeminiGenerateContentReasoningOnForcedToolChoice(req.payload, flags);
    payload = normalizeGeminiGenerateContentEmptyToolsToolChoice(payload, flags);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToGeminiGenerateContent(payload, req.candidate.rules);
    }
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
