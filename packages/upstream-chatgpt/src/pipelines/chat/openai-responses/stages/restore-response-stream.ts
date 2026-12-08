import { projectMovedChatGPTResponsesFields } from '../../../../responses-lite.ts';
import { restoreChatGPTResponsesOutput } from '../../../../responses-output.ts';
import { chatgptResponsesOpSpaces } from '../space.ts';
import { ok, required, transformStream } from '@floway-dev/pipeline';

// Wraps the decoded streaming Responses event sequence to restore Lite-moved
// top-level fields and recover terminal `response.output` omissions.
export const restoreChatGPTResponsesStreamStage = chatgptResponsesOpSpaces.openaiResponses.stage.step({
  name: 'chatgpt:openai-responses:restore-response-stream',
  request: {
    needs: {
      'chatgpt.movedFields': required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const movedFields = req['chatgpt.movedFields'];
    const hasMovedFields = Object.keys(movedFields).length > 0;
    const wrapped = transformStream(scope, res.response.value, reader => (async function* () {
      try {
        const projected = hasMovedFields
          ? projectMovedChatGPTResponsesFields(reader, movedFields)
          : reader;
        for await (const item of restoreChatGPTResponsesOutput(projected)) {
          yield item;
          if (!item.ok) return;
        }
      } finally {
        reader.discard();
      }
    })());
    return {
      ...res,
      response: ok(wrapped),
    };
  },
});
