import type { GatewayServices } from '../../../common/index.ts';
import {
  completeOpenAIResponsesEventResource,
  extractResponseResourceRequestDefaults,
  type ResponseResourceSources,
} from '../lib/response-resource.ts';
import { httpSessionWritesState } from '../lib/session-store.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

export const completeOpenAIResponsesResourceStage = defineStep({
  name: 'gateway:openai-responses:complete-response-resource',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  execute: async (req, scope) => {
    // Extract only scalar/config request defaults before crossing `scope.next`
    // so `req.payload.input` is eligible for GC during streaming and
    // `previous_response_id` is captured before `manage-session` strips it.
    const resourceSources: ResponseResourceSources = {
      request: extractResponseResourceRequestDefaults(req.payload),
      createdAt: Math.floor(scope.services.startedAt / 1000),
      stored: httpSessionWritesState(scope.services.auth.apiKey, req.payload.store),
    };

    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const completed = createStream(scope, producer =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
        const reader = producer.open(body);
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              return;
            }
            yield ok(completeOpenAIResponsesEventResource(item.value, resourceSources) as OpenAIResponsesStreamEventEx);
          }
        } finally {
          reader.discard();
        }
      })(), { moveResources: [body] });

    return {
      ...res,
      response: operationOk(head, completed),
    };
  },
});
