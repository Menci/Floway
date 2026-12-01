import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import {
  collectOpenAIResponsesTools,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const normalizeOpenAIResponsesEmptyToolsToolChoice = defineStage({
  name: 'openaiResponses.normalize-empty-tools-tool-choice',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const payload = facts.payload;
    if (
      !facts.model.enabledFlags.includes('empty-tools-tool-choice-none')
      || !Array.isArray(payload.tools)
      || payload.tools.length !== 0
      || collectOpenAIResponsesTools(payload).length !== 0
    ) {
      return await scope.next(facts);
    }
    return await scope.next({
      ...facts,
      payload: { ...payload, tool_choice: 'none' },
    });
  },
});
