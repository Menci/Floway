import { chatFactsFor } from '../../common/facts.ts';
import { flatMapProtocolEvents } from '../../common/lib/stream-transform.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

// Split combined choice+usage chunks into the choice delta followed by a
// spec-compliant `choices: []` usage carrier chunk.
// https://platform.openai.com/docs/api-reference/chat-streaming
export const normalizeOpenAIChatCompletionsUsageChunks = defineStage({
  name: 'openaiChatCompletions.normalize-usage-chunks',
  through: {
    request: { needs: {}, provides: {}, consumes: [] },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const stream = scope.wrapStream(
      answer.outcome.stream,
      (source, producer) => flatMapProtocolEvents<OpenAIChatCompletionsStreamEvent, OpenAIChatCompletionsStreamEvent>(
        source,
        producer,
        chunk => {
          if (!isJsonObject(chunk.usage) || chunk.choices.length === 0) return [chunk];
          const { usage, ...withoutUsage } = chunk;
          return [withoutUsage, { ...withoutUsage, choices: [], usage }];
        },
      ),
    );
    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
