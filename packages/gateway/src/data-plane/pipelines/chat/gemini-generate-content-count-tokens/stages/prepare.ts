import { klona } from 'klona/json';

import { applyRulesToUpstreamGeminiGenerateContent } from '../../common/lib/alias-rules.ts';
import { geminiGenerateContentCountTokensSpace } from '../lib/facts.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentCountTokensPayload,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = geminiGenerateContentCountTokensSpace;

export const prepareGeminiGenerateContentCountTokens = defineStage({
  name: 'geminiGenerateContentCountTokens.prepare',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
        payload: required<GeminiGenerateContentCountTokensPayload>(),
      },
      provides: {
        payload: required<GeminiGenerateContentCountTokensPayload>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    if (facts.aliasRules === undefined) return await scope.next(facts);
    const base: GeminiGenerateContentPayload = facts.payload.generateContentRequest !== undefined
      ? klona(facts.payload.generateContentRequest)
      : { contents: klona(facts.payload.contents ?? []) };
    const shaped = applyRulesToUpstreamGeminiGenerateContent(base, facts.aliasRules);
    return await scope.next({
      ...facts,
      payload: {
        generateContentRequest: { ...shaped, model: facts.model.id },
      },
    });
  },
});
