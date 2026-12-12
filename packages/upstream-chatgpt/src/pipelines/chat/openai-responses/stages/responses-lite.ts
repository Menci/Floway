import {
  encodeChatGPTResponsesLiteRequest,
  projectMovedChatGPTResponsesFields,
} from '../../../../responses-lite.ts';
import type { ChatGPTResponsesRequestContext } from '../../../common/lib/codex-request.ts';
import {
  createStream,
  defineStep,
  required,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  PROTOCOL_OPS,
  type OpenAIResponsesAction,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

// Symmetric Responses Lite membrane for `/codex/responses` and
// `/codex/responses/compact`: encodes top-level `tools` and `instructions` into
// Lite input items on the request path, and on `generate` projects those moved
// fields back onto decoded SSE response snapshots. Compaction responses carry
// no top-level response snapshot fields, so `compact` skips response projection.
export const chatgptOpenAIResponsesLiteMembraneStage = defineStep({
  name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:apply-responses-lite`,
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
      action: required<OpenAIResponsesAction>(),
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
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
    const context = req['chatgpt.responsesContext'];
    if (!context.responsesLite) {
      return await scope.next(req);
    }

    const encoded = encodeChatGPTResponsesLiteRequest(req.payload, context.identity.threadId);
    const res = await scope.next({
      ...req,
      payload: encoded.body,
    });
    if (req.action === 'compact' || !res.response.ok || Object.keys(encoded.movedFields).length === 0) {
      return res;
    }

    const { head, body } = res.response.value;
    const movedFields = encoded.movedFields;
    const projected = createStream(scope, producer => (async function* () {
      const reader = producer.open(body);
      try {
        for await (const item of projectMovedChatGPTResponsesFields(reader, movedFields)) {
          yield item;
          if (!item.ok) return;
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [body] });

    return {
      ...res,
      response: operationOk(head, projected),
    };
  },
});
