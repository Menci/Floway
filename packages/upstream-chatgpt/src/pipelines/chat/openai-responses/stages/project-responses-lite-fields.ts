import { chatgptModelUsesResponsesLite } from '../../../../models.ts';
import {
  extractChatGPTResponsesLiteMovedFields,
  projectMovedChatGPTResponsesFields,
} from '../../../../responses-lite.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type {
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

// Captures top-level `tools` and `instructions` moved into Lite input items
// during request shaping and restores them onto response snapshots in the
// decoded SSE stream.
export const chatgptOpenAIResponsesProjectResponsesLiteFieldsStage = defineStep({
  name: 'chatgpt:openai-responses:project-responses-lite-fields',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
  },
  execute: async (req, scope) => {
    const movedFields = chatgptModelUsesResponsesLite(req.model)
      ? extractChatGPTResponsesLiteMovedFields(req.payload)
      : {};
    const res = await scope.next(req);
    if (!res.response.ok || Object.keys(movedFields).length === 0) return res;

    const projected = transformStream(scope, res.response.value, reader => (async function* () {
      try {
        for await (const item of projectMovedChatGPTResponsesFields(reader, movedFields)) {
          yield item;
          if (!item.ok) return;
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: carryResources(ok(projected), projected),
    };
  },
});
