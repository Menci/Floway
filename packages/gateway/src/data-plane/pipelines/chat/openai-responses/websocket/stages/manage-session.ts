import { createOpenAIResponsesResponseId } from '../../lib/items.ts';
import {
  prepareSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../../lib/session.ts';
import { openaiResponsesWebSocketEdgeSpace } from '../space.ts';
import { err, optional, required } from '@floway-dev/pipeline';
import { upstreamOk } from '@floway-dev/upstream';

export const openaiResponsesWebSocketSessionStage = openaiResponsesWebSocketEdgeSpace.stage.step({
  name: 'gateway:openai-responses-websocket:manage-session',
  request: {
    needs: {
      payload: required,
      'ws.responseId': optional,
      'ws.sessionId': optional,
    },
    consumes: ['ws.responseId', 'ws.sessionId'],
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
    response: required,
  },
  execute: async (req, scope) => {
    const {
      'ws.responseId': wsResponseId,
      'ws.sessionId': wsSessionId,
      ...rest
    } = req;
    const originalPayload = req.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, wsSessionId);
    if (!prepared.ok) {
      return {
        response: err(prepared.error),
      };
    }

    const res = await scope.next({
      ...rest,
      payload: prepared.prepared.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const { head, value: stream, usageModelKey } = res.response.value;
    return {
      ...res,
      response: upstreamOk(
        head,
        wrapOpenAIResponsesSessionOutputStream(scope, stream, {
          store: prepared.prepared.store,
          wsSession: prepared.prepared.wsSession,
          responseId: wsResponseId ?? createOpenAIResponsesResponseId(),
          originalRequest: originalPayload,
          createdAt: Math.floor(scope.services.startedAt / 1000),
        }),
        usageModelKey,
      ),
    };
  },
});
