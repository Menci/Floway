import { checkWhitespaceOverflow } from '../../common/lib/whitespace-overflow.ts';
import {
  carryResources,
  defineStep,
  err,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamStreamError,
} from '@floway-dev/upstream';

const WHITESPACE_ABORT_MESSAGE = 'Copilot tool call arguments contained excessive consecutive whitespace, indicating a degenerate response.';

const isWhitespaceExceeded = (
  chunk: OpenAIChatCompletionsStreamEventEx,
  whitespaceByToolCall: Map<string, number>,
): boolean => {
  if (isOpenAIChatCompletionsErrorEvent(chunk)) return false;
  for (const choice of chunk.choices) {
    const toolCalls = choice.delta.tool_calls;
    if (!toolCalls) continue;

    for (const toolCall of toolCalls) {
      const args = toolCall.function?.arguments;
      if (!args) continue;

      const key = `${choice.index}:${toolCall.index}`;
      const current = whitespaceByToolCall.get(key) ?? 0;
      const { count, exceeded } = checkWhitespaceOverflow(args, current);
      whitespaceByToolCall.set(key, count);
      if (exceeded) return true;
    }
  }
  return false;
};

export const copilotOpenAIChatCompletionsGuardWhitespaceStage = defineStep({
  name: 'copilot:openai-chat-completions:guard-whitespace',
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const guarded = transformStream(scope, res.response.value, reader => (async function* () {
      const whitespaceByToolCall = new Map<string, number>();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (isWhitespaceExceeded(item.value, whitespaceByToolCall)) {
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
      ...res,
      response: carryResources(ok(guarded), guarded),
    };
  },
});
