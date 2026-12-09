import type { GatewayServices } from '../../../../common/space.ts';
import { createOpenAIResponsesResponseId } from '../../lib/items.ts';
import {
  prepareSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../../lib/session.ts';
import {
  carryResources,
  defineStep,
  ok,
  optional,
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

export const openaiResponsesWebSocketSessionStage = defineStep({
  name: 'gateway:openai-responses-websocket:manage-session',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
      'inbound.ws.responseId': optional<string>(),
      'inbound.ws.sessionId': optional<string>(),
    },
    consumes: ['inbound.ws.responseId', 'inbound.ws.sessionId'],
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
    const {
      'inbound.ws.responseId': wsResponseId,
      'inbound.ws.sessionId': wsSessionId,
      ...rest
    } = req;
    const originalPayload = req.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, wsSessionId);
    if (!prepared.ok) {
      return prepared.outcome;
    }

    const res = await scope.next({
      ...rest,
      payload: prepared.prepared.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const wrappedStream = wrapOpenAIResponsesSessionOutputStream(scope, res.response.value, {
      store: prepared.prepared.store,
      wsSession: prepared.prepared.wsSession,
      responseId: wsResponseId ?? createOpenAIResponsesResponseId(),
      originalRequest: originalPayload,
      createdAt: Math.floor(scope.services.startedAt / 1000),
    });
    return {
      ...res,
      response: carryResources(ok(wrappedStream), wrappedStream),
    };
  },
});
