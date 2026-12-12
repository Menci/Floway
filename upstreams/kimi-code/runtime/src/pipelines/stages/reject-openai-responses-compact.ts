import {
  defineStep,
  required,
  type Err,
} from '@floway-dev/pipeline';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  protocolError,
  type OpenAIResponsesAction,
  type OperationError,
} from '@floway-dev/upstream';

export const kimiCodeRejectOpenAIResponsesCompactStage = defineStep({
  name: 'kimi-code:openai-responses:reject-compact',
  request: {
    needs: {
      action: required<OpenAIResponsesAction>(),
    },
  },
  shortCircuit: {
    response: required<Err<OperationError<OpenAIErrorBody>>>(),
  },
  execute: async (req, scope) => {
    if (req.action === 'compact') {
      return {
        response: protocolError<OpenAIErrorBody>(400, {
          error: {
            type: 'invalid_request_error',
            message: "Upstream kind 'kimi-code' does not support native OpenAI Responses compaction.",
          },
        }),
      };
    }
    return await scope.next(req);
  },
});
