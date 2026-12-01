import { copilotOperationFacts } from '../../../common/facts.ts';
import { checkWhitespaceOverflow } from '../../../common/lib/whitespace-overflow.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const ABORT_MESSAGE = 'Copilot tool call arguments contained excessive consecutive whitespace, indicating a degenerate response.';

const isWhitespaceExceeded = (
  chunk: OpenAIChatCompletionsStreamEvent,
  whitespaceByIndex: Map<number, number>,
): boolean => {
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

/**
 * Guard Copilot's OpenAI Chat Completions stream against degenerate tool-call
 * arguments emitting only consecutive whitespace (`\r`, `\n`, `\t`).
 *
 * When local failure is decided on an `Ok` frame, yield the terminal `Err`
 * first and discard the remaining source stream only after `yield` resumes.
 * On a received upstream `Err`, yield it and return normally without calling
 * `discard`.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/commit/4c0d775e1dc6b8648c7ad5f21fb783fc3246facf
 * - https://github.com/caozhiyuan/copilot-api/commit/3cdc32c0811469da9eebec5ca3892caf068df542
 */
export const abortOnChatToolArgumentWhitespaceStage = copilotOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'copilot:openai-chat-completions:abort-on-tool-argument-whitespace',
  through: {
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'stream') return back;

    const wrappedStream = scope.wrapStream(
      back.outcome.stream,
      async function* (inner, producer) {
        const cursor = producer.read(inner);
        const whitespaceByIndex = new Map<number, number>();

        for await (const frame of cursor) {
          if (!frame.ok) {
            yield frame;
            return;
          }
          if (isWhitespaceExceeded(frame.value, whitespaceByIndex)) {
            producer.log.warn('Copilot: excessive consecutive whitespace in OpenAI Chat Completions tool call arguments, terminating stream');
            yield {
              ok: false as const,
              error: {
                kind: 'protocol' as const,
                cause: new Error(ABORT_MESSAGE),
              },
            };
            cursor.discard();
            return;
          }
          yield frame;
        }
      },
    );

    return {
      ...back,
      outcome: { kind: 'stream', stream: wrappedStream },
    };
  },
});
