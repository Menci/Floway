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

// Responses Lite membrane for `/codex/responses` and `/codex/responses/compact`:
// encodes top-level `tools` and `instructions` into Lite input items on ingress,
// and projects those moved fields back onto response snapshots only on `generate`
// because compaction responses carry no top-level snapshot fields.
export const chatgptOpenAIResponsesLiteMembraneStage = defineStep({
  name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:apply-responses-lite`,
  request: {
    needs: {
      'payload.unspilled': required<CanonicalOpenAIResponsesPayload>(),
      action: required<OpenAIResponsesAction>(),
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
    provides: {
      'payload.unspilled': required<CanonicalOpenAIResponsesPayload>(),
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

    const encoded = encodeChatGPTResponsesLiteRequest(req['payload.unspilled'], context.identity.threadId);
    const res = await scope.next({
      ...req,
      'payload.unspilled': encoded.body,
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
