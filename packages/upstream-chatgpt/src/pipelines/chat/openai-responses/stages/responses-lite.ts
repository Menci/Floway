import {
  encodeChatGPTResponsesLiteRequest,
  projectMovedChatGPTResponsesFields,
} from '../../../../responses-lite.ts';
import type { ChatGPTResponsesRequestContext } from '../../../space.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  UPSTREAM_OPS,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

// Symmetric Responses Lite membrane for `/codex/responses`: encodes top-level
// `tools` and `instructions` into Lite input items on the request path and
// projects those moved fields back onto decoded SSE response snapshots.
export const chatgptOpenAIResponsesLiteMembraneStage = defineStep({
  name: `chatgpt:${UPSTREAM_OPS.openaiResponses.slug}:apply-responses-lite`,
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
    provides: {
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
    const context = req['chatgpt.responsesContext'];
    if (!context.responsesLite) {
      return await scope.next(req);
    }

    const encoded = encodeChatGPTResponsesLiteRequest(req.payload, context.identity.threadId);
    const res = await scope.next({
      ...req,
      payload: encoded.body,
    });
    if (!res.response.ok || Object.keys(encoded.movedFields).length === 0) {
      return res;
    }

    const projected = transformStream(scope, res.response.value, reader => (async function* () {
      try {
        for await (const item of projectMovedChatGPTResponsesFields(reader, encoded.movedFields)) {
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

// Request-only Responses Lite encoder for `/codex/responses/compact`, whose
// scalar compaction response carries no top-level response snapshot fields.
export const chatgptOpenAIResponsesCompactEncodeLiteStage = defineStep({
  name: `chatgpt:${UPSTREAM_OPS.openaiResponsesCompact.slug}:encode-responses-lite`,
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  execute: async (req, scope) => {
    const context = req['chatgpt.responsesContext'];
    if (!context.responsesLite) {
      return await scope.next(req);
    }

    const encoded = encodeChatGPTResponsesLiteRequest(req.payload, context.identity.threadId);
    return await scope.next({
      ...req,
      payload: encoded.body,
    });
  },
});
