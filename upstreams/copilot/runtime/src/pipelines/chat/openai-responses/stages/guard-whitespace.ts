import { checkWhitespaceOverflow } from '../../common/lib/whitespace-overflow.ts';
import { readSafeJsonInteger } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
  transformStream,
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
    const log = scope.log;
    const whitespaceByOutputIndex = new Map<number, number>();
    const guarded = transformStream(scope, body, (event, ctrl) => {
      if (event.type === 'response.function_call_arguments.delta') {
        const outputIndex = readSafeJsonInteger(event.output_index);
        if (outputIndex === undefined || outputIndex < 0) {
          throw new RangeError(`Invalid OpenAI Responses output_index: ${String(event.output_index)}`);
        }
        const current = whitespaceByOutputIndex.get(outputIndex) ?? 0;
        const { count, exceeded } = checkWhitespaceOverflow(event.delta, current);
        whitespaceByOutputIndex.set(outputIndex, count);
        if (exceeded) {
          log.warn('Copilot: infinite whitespace detected in OpenAI Responses function call arguments, aborting stream');
          ctrl.emit(whitespaceAbortErrorEvent());
          ctrl.end();
          return;
        }
      }
      ctrl.emit(event);
    });

    return {
      ...res,
      response: operationOk(head, guarded),
    };
  },
});
