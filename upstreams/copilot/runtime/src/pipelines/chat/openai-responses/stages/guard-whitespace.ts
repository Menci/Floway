import { checkWhitespaceOverflow } from '../../common/lib/whitespace-overflow.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
} from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type OpenAIResponsesAction,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

const WHITESPACE_ABORT_MESSAGE = 'Tool call arguments contained excessive whitespace, indicating a degenerate response.';

const whitespaceAbortErrorEvent = (): OpenAIResponsesStreamEventEx => ({
  type: 'error',
  message: WHITESPACE_ABORT_MESSAGE,
  code: 'api_error',
});

export const copilotOpenAIResponsesGuardWhitespaceStage = defineStep({
  name: 'copilot:openai-responses:guard-whitespace',
  request: {
    needs: {
      action: required<OpenAIResponsesAction>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (req.action !== 'generate' || !res.response.ok) return res;

    const { head, body } = res.response.value;
    const guarded = createStream(scope, producer => (async function* () {
      const reader = producer.open(body);
      const whitespaceByOutputIndex = new Map<number, number>();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const event = item.value;
          if (event.type === 'response.function_call_arguments.delta') {
            const current = whitespaceByOutputIndex.get(event.output_index) ?? 0;
            const { count, exceeded } = checkWhitespaceOverflow(event.delta, current);
            whitespaceByOutputIndex.set(event.output_index, count);
            if (exceeded) {
              producer.log.warn('Copilot: infinite whitespace detected in OpenAI Responses function call arguments, aborting stream');
              yield ok(whitespaceAbortErrorEvent());
              reader.discard();
              return;
            }
          }
          yield item;
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [body] });

    return {
      ...res,
      response: operationOk(head, guarded),
    };
  },
});
