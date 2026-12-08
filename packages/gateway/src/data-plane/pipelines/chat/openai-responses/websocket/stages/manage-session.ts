import { createOpenAIResponsesResponseId } from '../../lib/items.ts';
import {
  prepareSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../../lib/session.ts';
import { openaiResponsesWebSocketEdgeSpace } from '../space.ts';
import { err, ok, optional, required } from '@floway-dev/pipeline';

export const openaiResponsesWebSocketSessionStage = openaiResponsesWebSocketEdgeSpace.stage.step({
  name: 'gateway:openai-responses-websocket:manage-session',
  request: {
    needs: {
      payload: required,
      delivery: required,
      'ws.responseId': optional,
      'ws.sessionId': optional,
    },
    provides: {
      payload: required,
    },
  },
  response: {
    needs: {
      'http.head': required,
      response: required,
    },
    provides: {
      response: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, req['ws.sessionId']);
    if (!prepared.ok) {
      return {
        'http.head': null,
        response: err(prepared.error),
      };
    }

    const res = await scope.next({
      ...req,
      payload: prepared.prepared.hydratedPayload,
    });
    if (!res.response.ok) return res;

    return {
      ...res,
      response: ok(wrapOpenAIResponsesSessionOutputStream(scope, res.response.value, {
        store: prepared.prepared.store,
        wsSession: prepared.prepared.wsSession,
        responseId: req['ws.responseId'] ?? createOpenAIResponsesResponseId(),
        originalRequest: originalPayload,
        createdAt: req.delivery.createdAt,
      })),
    };
  },
});
