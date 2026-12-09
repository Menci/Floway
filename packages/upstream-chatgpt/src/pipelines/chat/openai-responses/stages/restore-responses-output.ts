import { restoreChatGPTResponsesOutput } from '../../../../responses-output.ts';
import {
  carryResources,
  ok,
  required,
  transformStream,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

// Reconstructs closed `output_item.done` items omitted from terminal Codex
// `response.{completed,incomplete,failed}` snapshots.
export const chatgptRestoreResponsesOutputStage: Step<
  UpstreamRequest<'openaiResponses'>,
  UpstreamResponse<'openaiResponses'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'chatgpt:openai-responses:restore-responses-output',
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
