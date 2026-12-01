import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'anthropicMessages'>();

export const normalizeAnthropicMessagesEmptyToolsToolChoice = defineStage({
  name: 'anthropicMessages.normalize-empty-tools-tool-choice',
  through: {
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<AnthropicMessagesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: (facts, scope) => {
    if (
      !facts.model.enabledFlags.includes('empty-tools-tool-choice-none')
      || !Array.isArray(facts.payload.tools)
      || facts.payload.tools.length !== 0
    ) {
      return scope.next(facts);
    }
    return scope.next({
      ...facts,
      payload: { ...facts.payload, tool_choice: { type: 'none' } },
    });
  },
});
