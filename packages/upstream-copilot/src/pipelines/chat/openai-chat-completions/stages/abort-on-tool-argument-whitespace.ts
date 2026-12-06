import { defineCopilotOpSpace } from '../../../dispatch.ts';
import { checkWhitespaceOverflow } from '../../common/whitespace-overflow.ts';
import { err, required, transformStream } from '@floway-dev/pipeline';
import { isOpenAIChatCompletionsErrorEvent, type OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import { streamOutcome, type UpstreamStreamError } from '@floway-dev/upstream';

/**
 * Copilot has been observed to emit only whitespace (`\r`, `\n`, `\t`) inside
 * `function.arguments` deltas until `max_tokens`, never producing valid JSON.
 * Detect that pattern per tool call and yield a terminal stream `Err` so every
 * consumer sees the gateway's standard upstream stream error path without
 * panicking.
 *
 * The OpenAI Chat Completions protocol cannot express a stream error in-band:
 * the `finish_reason` enum lacks an 'error' value, and the de-facto
 * `data: {"error":{...}}` chunk pattern is only recognized by some translators.
 * Yielding a terminal stream `Err` and discarding the upstream reader keeps
 * abort semantics uniform across every consumer.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/commit/4c0d775e1dc6b8648c7ad5f21fb783fc3246facf
 * - https://github.com/caozhiyuan/copilot-api/commit/3cdc32c0811469da9eebec5ca3892caf068df542
 */
const WHITESPACE_ABORT_MESSAGE = 'Copilot tool call arguments contained excessive consecutive whitespace, indicating a degenerate response.';

const isWhitespaceExceeded = (
  chunk: OpenAIChatCompletionsStreamEventEx,
  whitespaceByIndex: Map<number, number>,
): boolean => {
  if (isOpenAIChatCompletionsErrorEvent(chunk)) return false;
  for (const choice of chunk.choices) {
    const toolCalls = choice.delta.tool_calls;
    if (!toolCalls) continue;

    for (const toolCall of toolCalls) {
      const args = toolCall.function?.arguments;
      if (!args) continue;

      const current = whitespaceByIndex.get(toolCall.index) ?? 0;
      const { count, exceeded } = checkWhitespaceOverflow(args, current);
      whitespaceByIndex.set(toolCall.index, count);
      if (exceeded) return true;
    }
  }
  return false;
};

const space = defineCopilotOpSpace<'openaiChatCompletions'>();

export const abortOnToolArgumentWhitespaceStage = space.defineStage({
  name: 'copilot:openai-chat-completions:abort-on-tool-argument-whitespace',
  through: {
    response: {
      needs: { outcome: required },
      provides: { outcome: required },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const stream = transformStream(scope, answer.outcome.stream, reader => (async function* () {
      const whitespaceByIndex = new Map<number, number>();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (isWhitespaceExceeded(item.value, whitespaceByIndex)) {
            yield err<UpstreamStreamError>({
              kind: 'incomplete',
              message: WHITESPACE_ABORT_MESSAGE,
            });
            reader.discard();
            return;
          }
          yield item;
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...answer,
      outcome: streamOutcome(stream),
    };
  },
});
