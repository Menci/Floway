import type { GatewayServices } from '../../../common/index.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import {
  resolveSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../lib/session.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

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
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const resolved = await resolveSessionInput(originalPayload, scope.services, undefined);
    if (!resolved.ok) {
      return resolved.outcome;
    }

    const res = await scope.next({
      ...req,
      payload: resolved.session.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const wrappedStream = wrapOpenAIResponsesSessionOutputStream(scope, res.response.value, {
      store: resolved.session.store,
      wsSession: undefined,
      responseId: createOpenAIResponsesResponseId(),
      originalRequest: originalPayload,
      createdAt: Math.floor(scope.services.startedAt / 1000),
    });
    return {
      ...res,
      response: carryResources(ok(wrappedStream), wrappedStream),
    };
  },
});
