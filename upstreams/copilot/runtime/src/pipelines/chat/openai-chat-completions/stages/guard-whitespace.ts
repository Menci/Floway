import { checkWhitespaceOverflow } from '../../common/lib/whitespace-overflow.ts';
import { requireNonNegativeSafeJsonInteger } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
  transformStream,
} from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  operationOk,
  type ProtocolOperationResult,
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

      const choiceKey = requireNonNegativeSafeJsonInteger(choice.index, 'Chat Completions choice index');
      const toolKey = requireNonNegativeSafeJsonInteger(toolCall.index, 'Chat Completions tool call index');
      const key = `${choiceKey}:${toolKey}`;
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
      response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const whitespaceByToolCall = new Map<string, number>();
    const guarded = transformStream(scope, body, (event, ctrl) => {
      if (isWhitespaceExceeded(event, whitespaceByToolCall)) {
        ctrl.fail({
          kind: 'incomplete',
          message: WHITESPACE_ABORT_MESSAGE,
        });
        return;
      }
      ctrl.emit(event);
    });

    return {
      ...res,
      response: operationOk(head, guarded),
    };
  },
});
