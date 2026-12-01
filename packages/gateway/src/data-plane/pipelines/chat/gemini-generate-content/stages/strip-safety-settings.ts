import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { ChatTargetApi } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'geminiGenerateContent'>();

export const stripGeminiGenerateContentSafetySettings = defineStage({
  name: 'geminiGenerateContent.strip-safety-settings',
  through: {
    request: {
      needs: {
        payload: required<GeminiGenerateContentPayload>(),
        target: required<ChatTargetApi>(),
      },
      provides: { payload: required<GeminiGenerateContentPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: (facts, scope) => {
    if (facts.target === 'geminiGenerateContent' || facts.payload.safetySettings === undefined) {
      return scope.next(facts);
    }
    const { safetySettings: _safetySettings, ...payload } = facts.payload;
    return scope.next({ ...facts, payload });
  },
});
