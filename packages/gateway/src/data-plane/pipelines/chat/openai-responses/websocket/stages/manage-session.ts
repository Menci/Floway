import { createOpenAIResponsesResponseId } from '../../lib/items.ts';
import {
  prepareSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../../lib/session.ts';
import { openaiResponsesWebSocketEdgeSpace } from '../space.ts';
import { carryResources, ok, optional, required } from '@floway-dev/pipeline';

export const openaiResponsesWebSocketSessionStage = openaiResponsesWebSocketEdgeSpace.stage.step({
  name: 'gateway:openai-responses-websocket:manage-session',
  request: {
    needs: {
      payload: required,
      'inbound.ws.responseId': optional,
      'inbound.ws.sessionId': optional,
    },
    consumes: ['inbound.ws.responseId', 'inbound.ws.sessionId'],
    provides: {
      payload: required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  shortCircuit: {
    'outbound.http.head': required,
    response: required,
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
