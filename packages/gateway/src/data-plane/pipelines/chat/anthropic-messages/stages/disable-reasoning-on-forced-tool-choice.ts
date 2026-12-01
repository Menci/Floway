import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'anthropicMessages'>();

const hasForcedToolChoice = (payload: AnthropicMessagesPayload): boolean =>
  payload.tool_choice?.type === 'tool' || payload.tool_choice?.type === 'any';

const disableAnthropicMessagesReasoning = (payload: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  const { output_config: outputConfig, ...rest } = payload;
  const next: AnthropicMessagesPayload = { ...rest, thinking: { type: 'disabled' } };
  if (outputConfig) {
    const { effort: _effort, ...remaining } = outputConfig;
    if (Object.keys(remaining).length > 0) next.output_config = remaining;
  }
  return next;
};

export const disableAnthropicMessagesForcedToolReasoning = defineStage({
  name: 'anthropicMessages.disable-reasoning-on-forced-tool-choice',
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
      !facts.model.enabledFlags.includes('disable-reasoning-on-forced-tool-choice')
      || !hasForcedToolChoice(facts.payload)
    ) {
      return scope.next(facts);
    }
    return scope.next({
      ...facts,
      payload: disableAnthropicMessagesReasoning(facts.payload),
    });
  },
});
