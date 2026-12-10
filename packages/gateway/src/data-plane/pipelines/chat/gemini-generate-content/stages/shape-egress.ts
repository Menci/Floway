import { applyRulesToGeminiGenerateContent } from '../../common/index.ts';
import { defineStep, optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';

export const shapeGeminiGenerateContentEgressStage = defineStep({
  name: 'gateway:gemini-generate-content:shape-egress',
  request: {
    needs: {
      aliasRules: optional<AliasRules>(),
      payload: required<GeminiGenerateContentPayloadEx>(),
    },
    provides: {
      payload: required<GeminiGenerateContentPayloadEx>(),
    },
  },
  execute: async (req, scope) => {
    if (req.aliasRules === undefined) return await scope.next(req);
    const payload = applyRulesToGeminiGenerateContent(req.payload, req.aliasRules);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
