import { restoreChatGPTResponsesOutput } from '../../../../responses-output.ts';
import {
  defineStep,
  required,
  transformStream,
} from '@floway-dev/pipeline';
import {
  operationOk,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

// Reconstructs closed `output_item.done` items omitted from terminal Codex
// `response.{completed,incomplete,failed}` snapshots.
export const chatgptOpenAIResponsesRestoreResponsesOutputStage = defineStep({
  name: 'chatgpt:openai-responses:restore-responses-output',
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
    if (!res.response.ok) return res;

    const { head, value } = res.response.value;
    const restored = transformStream(scope, value, reader => (async function* () {
      try {
        for await (const item of restoreChatGPTResponsesOutput(reader)) {
          yield item;
          if (!item.ok) return;
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: operationOk(head, restored),
    };
  },
});
