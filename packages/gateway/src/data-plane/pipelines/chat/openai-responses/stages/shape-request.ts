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
import { defineStep, optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream';

// Request-only payload shaping (stateless, infallible, no services or response transforms).
export const shapeOpenAIResponsesRequestStage = defineStep({
  name: 'gateway:openai-responses:shape-request',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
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
    if (req.aliasRules !== undefined) {
      payload = applyRulesToOpenAIResponses(payload, req.aliasRules);
    }
    payload = nullOpenAIResponsesUnresolvedFunctionCallNamespace(payload, flags);
    payload = applyOpenAIResponsesRoleCompatibility(payload, flags);
    payload = normalizeOpenAIResponsesVendorDeepSeek(payload, flags);
    payload = normalizeOpenAIResponsesVendorQwen(payload, flags);
    payload = forceOpenAIResponsesStoreFalse(payload, flags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
