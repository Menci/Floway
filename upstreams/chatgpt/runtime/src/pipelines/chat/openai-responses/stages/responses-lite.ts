import {
  encodeChatGPTResponsesLiteRequest,
  projectMovedChatGPTResponsesFields,
} from '../../../../responses-lite.ts';
import type { ChatGPTResponsesRequestContext } from '../../../common/lib/codex-request.ts';
import {
  createStream,
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import {
  containsLazyText,
  isLazyText,
  unspillAllLazyText,
  unspillLazyText,
  type TextValue,
} from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  PROTOCOL_OPS,
  type OpenAIResponsesAction,
  type ProtocolOperationResult,
  type UpstreamServices,
} from '@floway-dev/upstream';

// Responses Lite membrane for `/codex/responses` and `/codex/responses/compact`:
// encodes top-level `tools` and `instructions` into Lite input items on ingress,
// and projects those moved fields back onto response snapshots only on `generate`
// because compaction responses carry no top-level snapshot fields.
export const chatgptOpenAIResponsesLiteMembraneStage = defineStep({
  name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:apply-responses-lite`,
  services: service<UpstreamServices>(),
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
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

    let payload = req.payload;
    if (isLazyText(payload.instructions) || containsLazyText(payload.tools)) {
      const [instructions, tools] = await Promise.all([
        isLazyText(payload.instructions)
          ? unspillLazyText(payload.instructions, scope.services.fileStore)
          : Promise.resolve(payload.instructions),
        containsLazyText(payload.tools)
          ? unspillAllLazyText(payload.tools, scope.services.fileStore)
          : Promise.resolve(payload.tools),
      ]);
      payload = {
        ...payload,
        ...(instructions === undefined ? {} : { instructions }),
        ...(tools === undefined ? {} : { tools }),
      };
    }

    const encoded = encodeChatGPTResponsesLiteRequest(payload, context.identity.threadId);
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
