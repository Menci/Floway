import { createChatGPTResponsesOutputRestorer } from '../../../../responses-output.ts';
import {
  defineStep,
  required,
  transformStream,
} from '@floway-dev/pipeline';
import {
  operationOk,
  type OpenAIResponsesAction,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

// Reconstructs closed `output_item.done` items omitted from terminal Codex
// `response.{completed,incomplete,failed}` snapshots on `generate` turns.
export const chatgptOpenAIResponsesRestoreResponsesOutputStage = defineStep({
  name: 'chatgpt:openai-responses:restore-responses-output',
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
    const restoreEvent = createChatGPTResponsesOutputRestorer();
    const restored = transformStream(scope, body, (event, ctrl) => {
      ctrl.emit(restoreEvent(event));
    });

    return {
      ...res,
      response: operationOk(head, restored),
    };
  },
});
