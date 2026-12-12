import type { GatewayServices } from '../../../common/index.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import { extractResponseResourceRequestDefaults } from '../lib/response-resource.ts';
import {
  resolveSessionInput,
  sessionErrorToOperationError,
  wrapOpenAIResponsesSessionOutputStream,
} from '../lib/session.ts';
import type { OpenAIResponsesAction } from '../space.ts';
import {
  defineStep,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { operationOk, type ProtocolOperationResult } from '@floway-dev/upstream';

export const manageOpenAIResponsesHttpSessionStage = defineStep({
  name: 'gateway:openai-responses:manage-session',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
      openaiResponsesAction: optional<OpenAIResponsesAction>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const isCompact = req.openaiResponsesAction === 'compact';
    const resolved = await resolveSessionInput(originalPayload, scope.services);
    if (!resolved.ok) {
      return { response: sessionErrorToOperationError(resolved.error) };
    }

    // Extract only scalar/config request defaults before crossing `scope.next`
    // so `originalPayload.input` is eligible for GC during streaming. Compact
    // responses omit `ResponseResource` defaults and are completed as
    // `CompactResource` by the HTTP encoder.
    const resourceSources = isCompact
      ? undefined
      : {
          request: extractResponseResourceRequestDefaults(originalPayload),
          createdAt: Math.floor(scope.services.startedAt / 1000),
          stored: resolved.session.store.writesState,
        };

    const res = await scope.next({
      ...req,
      payload: resolved.session.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const wrappedStream = wrapOpenAIResponsesSessionOutputStream(scope, body, {
      store: resolved.session.store,
      responseId: createOpenAIResponsesResponseId(),
      ...(resourceSources !== undefined ? { resourceSources } : {}),
    });
    return {
      ...res,
      response: operationOk(head, wrappedStream),
    };
  },
});
