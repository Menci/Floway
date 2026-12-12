import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import { applyRulesToOpenAIResponses } from '../../common/index.ts';
import { normalizeAssistantInputText } from '../lib/items.ts';
import {
  applyOpenAIResponsesRoleCompatibility,
  disableOpenAIResponsesReasoningOnForcedToolChoice,
  forceOpenAIResponsesStoreFalse,
  normalizeOpenAIResponsesEmptyToolsToolChoice,
  normalizeOpenAIResponsesVendorDeepSeek,
  normalizeOpenAIResponsesVendorQwen,
  nullOpenAIResponsesUnresolvedFunctionCallNamespace,
  stripOpenAIResponsesPromptCacheKey,
} from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream';

// Target-side request shaping: stateless, infallible, and `services`-free
// transforms driven by canonical assistant-text normalization,
// `model.enabledFlags` (including DeepSeek/Qwen outbound normalizers and
// `store: false`), and `candidate.rules`. Client-policy and semantic request
// shims run before this stage; upstream wire quirks stay in the owning
// upstream package.
// Keep this boundary comment synchronized across all four chat
// `stages/shape-request.ts` and `target.ts` files (preserving protocol-specific
// differences) and review sibling chat targets together when changing it.
export const shapeOpenAIResponsesRequestStage = defineStep({
  name: 'gateway:openai-responses:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  execute: async (req, scope) => {
    const flags = req.model.enabledFlags;
    const normalizedInput = normalizeAssistantInputText(req.payload.input);
    let payload = normalizedInput === req.payload.input
      ? req.payload
      : { ...req.payload, input: normalizedInput };
    payload = disableOpenAIResponsesReasoningOnForcedToolChoice(payload, flags);
    payload = normalizeOpenAIResponsesEmptyToolsToolChoice(payload, flags);
    payload = stripOpenAIResponsesPromptCacheKey(payload, flags);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToOpenAIResponses(payload, req.candidate.rules);
    }
    payload = nullOpenAIResponsesUnresolvedFunctionCallNamespace(payload, flags);
    payload = applyOpenAIResponsesRoleCompatibility(payload, flags);
    payload = normalizeOpenAIResponsesVendorDeepSeek(payload, flags);
    payload = normalizeOpenAIResponsesVendorQwen(payload, flags);
    payload = forceOpenAIResponsesStoreFalse(payload, flags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
