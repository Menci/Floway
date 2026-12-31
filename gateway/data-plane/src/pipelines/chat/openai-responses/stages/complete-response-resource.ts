import type { GatewayServices } from '../../../common/index.ts';
import {
  completeOpenAIResponsesEventResource,
  extractResponseResourceRequestDefaults,
  type ResponseResourceSources,
} from '../lib/response-resource.ts';
import { httpSessionWritesState } from '../lib/session/store.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
  transformStream,
  service,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

export const completeOpenAIResponsesResourceStage = defineStep({
  name: 'gateway:openai-responses:complete-response-resource',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  execute: async (req, scope) => {
    // Mounted ahead of `manage-session` so `previous_response_id` is still
    // present; extract `input`-free request defaults before crossing
    // `scope.next` so `req.payload.input` stays eligible for GC across I/O and
    // streaming.
    const resourceSources: ResponseResourceSources = {
      request: await extractResponseResourceRequestDefaults(req.payload, scope.services.fileStore),
      createdAt: Math.floor(scope.services.startedAt / 1000),
      stored: httpSessionWritesState(
        scope.services.auth.clientSettings.openaiResponsesRetentionSeconds.value,
        req.payload.store,
      ),
    };

    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const completed = transformStream(scope, body, (event, ctrl) => {
      ctrl.emit(completeOpenAIResponsesEventResource(event, resourceSources));
    });

    return {
      ...res,
      response: operationOk(head, completed),
    };
  },
});
