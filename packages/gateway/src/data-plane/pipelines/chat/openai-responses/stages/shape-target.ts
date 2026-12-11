import { applyRulesToOpenAIResponses } from '../../common/index.ts';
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

export const shapeOpenAIResponsesTargetStage = defineStep({
  name: 'gateway:openai-responses:shape-target',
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
    let payload = disableOpenAIResponsesReasoningOnForcedToolChoice(req.payload, flags);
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
