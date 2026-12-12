import type { GatewayServices } from '../../../common/index.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import {
  resolveSessionInput,
  sessionErrorToOperationError,
  wrapOpenAIResponsesSessionOutputStream,
} from '../lib/session.ts';
import {
  defineStep,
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
    const resolved = await resolveSessionInput(originalPayload, scope.services);
    if (!resolved.ok) {
      return { response: sessionErrorToOperationError(resolved.error) };
    }

    const res = await scope.next({
      ...req,
      payload: resolved.session.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const wrappedStream = wrapOpenAIResponsesSessionOutputStream(scope, body, {
      store: resolved.session.store,
      responseId: createOpenAIResponsesResponseId(),
      originalRequest: originalPayload,
      createdAt: Math.floor(scope.services.startedAt / 1000),
    });
    return {
      ...res,
      response: operationOk(head, wrappedStream),
    };
  },
});
