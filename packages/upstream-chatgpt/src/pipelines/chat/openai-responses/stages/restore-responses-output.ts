import { restoreChatGPTResponsesOutput } from '../../../../responses-output.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type {
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

// Reconstructs closed `output_item.done` items omitted from terminal Codex
// `response.{completed,incomplete,failed}` snapshots.
export const chatgptOpenAIResponsesRestoreResponsesOutputStage = defineStep({
  name: 'chatgpt:openai-responses:restore-responses-output',
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const restored = transformStream(scope, res.response.value, reader => (async function* () {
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
      response: carryResources(ok(restored), restored),
    };
  },
});
