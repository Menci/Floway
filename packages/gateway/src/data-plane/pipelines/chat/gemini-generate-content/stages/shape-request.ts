import { applyRulesToGeminiGenerateContent } from '../../common/index.ts';
import {
  disableGeminiGenerateContentReasoningOnForcedToolChoice,
  normalizeGeminiGenerateContentEmptyToolsToolChoice,
} from '../lib/shape.ts';
import { defineStep, optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamModel } from '@floway-dev/upstream';

// Request-only payload shaping (stateless, infallible, no services or response transforms).
export const shapeGeminiGenerateContentRequestStage = defineStep({
  name: 'gateway:gemini-generate-content:shape-request',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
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
    if (req.aliasRules !== undefined) {
      payload = applyRulesToGeminiGenerateContent(payload, req.aliasRules);
    }
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
