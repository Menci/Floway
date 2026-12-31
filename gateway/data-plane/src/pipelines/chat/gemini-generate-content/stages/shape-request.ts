import { applyRulesToGeminiGenerateContent } from '../../common/index.ts';
import {
  applyGeminiGenerateContentForceBreakPrefixCache,
  applyGeminiGenerateContentMergeConsecutiveSameRole,
  applyGeminiGenerateContentMinMaxTokens,
  applyGeminiGenerateContentMissingThoughtSignature,
  applyGeminiGenerateContentRoleCompatibility,
  normalizeGeminiGenerateContentEmptyToolsToolChoice,
} from '../lib/shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required } from '@floway-dev/pipeline';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamModel } from '@floway-dev/upstream';

// Target-side request shaping: stateless, infallible, and `services`-free
// transforms driven strictly by `model.options` and `candidate.rules`.
// Client-policy and semantic request transforms run before this stage so
// `model.options` and `candidate.rules` finalize outbound request fields;
// upstream wire quirks stay in the owning upstream package.
// Keep this boundary comment synchronized across all four chat
// `stages/shape-request.ts` and `target.ts` files (preserving protocol-specific
// differences) and review sibling chat targets together when changing it.
export const shapeGeminiGenerateContentRequestStage = defineStep({
  name: 'gateway:gemini-generate-content:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<GeminiGenerateContentPayload<TextValue>>(),
    },
    provides: {
      payload: required<GeminiGenerateContentPayload<TextValue>>(),
    },
  },
  execute: async (req, scope) => {
    const options = req.model.options;
    let payload = normalizeGeminiGenerateContentEmptyToolsToolChoice(req.payload, options);
    payload = applyGeminiGenerateContentForceBreakPrefixCache(payload, options);
    payload = applyGeminiGenerateContentRoleCompatibility(payload, options);
    payload = applyGeminiGenerateContentMergeConsecutiveSameRole(payload, options);
    payload = applyGeminiGenerateContentMissingThoughtSignature(payload, options);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToGeminiGenerateContent(payload, req.candidate.rules);
    }
    payload = applyGeminiGenerateContentMinMaxTokens(payload, options);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
